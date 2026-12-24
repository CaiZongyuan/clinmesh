// @vitest-environment jsdom

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import type {
  DiagnosisDraftEntry,
  DiagnosisState,
  DoctorCaseDetail,
  DoctorCompletedCaseDetail,
  LaboratoryRequest,
} from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { DoctorWorkspace } from '../features/outpatient/doctor-workspace.tsx'
import { WebApp } from './web-app.tsx'
import userEvent from '@testing-library/user-event'
import {
  forbiddenChineseClinicalUiTerms,
  doctorTriage,
  doctorPresentation,
  structuredClinicalDocument,
  revisedStructuredClinicalDocument,
  doctorSession,
  administratorAsDoctorSession,
  pharmacistSession,
  commandResponse,
  pagination,
  prerequisiteSatisfiedOutpatientSlice,
  createMockChangesetGroup,
  createMockChangesetRouter,
  documentQualityFetch,
  stubDoctorCompletedCaseLibrary,
  openRoleConsultationWindow,
  openRoleWorkspaceTab,
  registerRoleWorkspaceDomHooks,
  waitForRoleWorkspace,
} from './role-workspaces.fixture.ts'

describe('role workspaces: clinical records, prescriptions, completed cases, and pharmacy', { timeout: 15_000 }, () => {
  registerRoleWorkspaceDomHooks()

  it('saves and confirms independent primary and secondary diagnoses from the controlled catalog', async () => {
    const patient = {
      birthDate: '1990-05-10',
      gender: 'male',
      id: 'patient-independent-diagnosis',
      identifier: 'CM-SYN-DIAGNOSIS-001',
      name: '合成患者周明',
      synthetic: true,
      versionId: '1',
    }
    const diagnoses = [{
      code: 'J10.1',
      id: 'diagnosis-influenza',
      nameEn: 'Influenza with respiratory manifestations',
      nameZh: '流感伴其他呼吸道表现',
      system: 'http://hl7.org/fhir/sid/icd-10',
      version: 1,
    }, {
      code: 'J06.9',
      id: 'diagnosis-acute-upper-respiratory-infection',
      nameEn: 'Acute upper respiratory infection',
      nameZh: '急性上呼吸道感染',
      system: 'http://hl7.org/fhir/sid/icd-10',
      version: 1,
    }, {
      code: 'R50.9',
      id: 'diagnosis-fever',
      nameEn: 'Fever, unspecified',
      nameZh: '发热，未特指',
      system: 'http://hl7.org/fhir/sid/icd-10',
      version: 1,
    }]
    const draftEntries: [DiagnosisDraftEntry, DiagnosisDraftEntry] = [{
      catalogItemId: 'diagnosis-influenza',
      note: '结合甲型流感抗原结果。',
      referenceConcept: {
        code: 'J10.1',
        display: '流感伴其他呼吸道表现',
        id: 'diagnosis-influenza',
        sourceLocator: 'concepts[0]',
        system: 'http://hl7.org/fhir/sid/icd-10',
        version: '2026',
      },
      role: 'primary',
    }, {
      catalogItemId: 'diagnosis:hypertension',
      referenceConcept: {
        code: 'I10',
        display: '原发性高血压',
        id: 'diagnosis:hypertension',
        sourceLocator: 'concepts[1]',
        system: 'urn:clinmesh:reference:nhsa-diagnosis',
        version: '2022',
      },
      role: 'secondary',
    }]
    const confirmation = {
      confirmedAt: '2026-08-24T09:00:00+08:00',
      entries: [{
        ...draftEntries[0],
        code: 'J10.1',
        conditionId: 'condition-diagnosis-primary',
        conditionVersion: '1',
        display: '流感伴其他呼吸道表现',
        system: 'http://hl7.org/fhir/sid/icd-10',
      }, {
        ...draftEntries[1],
        code: 'I10',
        conditionId: 'condition-diagnosis-secondary',
        conditionVersion: '1',
        display: '原发性高血压',
        system: 'urn:clinmesh:reference:nhsa-diagnosis',
      }],
      id: 'diagnosis-confirmation-1',
      provenanceId: 'provenance-diagnosis-1',
      revisionNumber: 1,
    }
    const diagnosisQueries: Array<string | null> = []
    let diagnosis: DiagnosisState | undefined
    let encounterVersion = '6'
    let signCount = 0
    const changesets = createMockChangesetRouter({
      patientIdBySubject: { 'case-independent-diagnosis': patient.id },
      onSign: (_input, selectedGroups) => {
        signCount += 1
        const diagGroup = selectedGroups.find(g => g.groupKind === 'diagnosis-set')
        expect(diagGroup).toBeDefined()
        const items = Array.isArray(diagGroup?.payload.items) ? diagGroup.payload.items : []
        expect(items).toHaveLength(2)
        expect(items).toEqual([
          expect.objectContaining({ catalogItemId: draftEntries[0].catalogItemId, role: 'primary', note: draftEntries[0].note }),
          expect.objectContaining({ catalogItemId: draftEntries[1].catalogItemId, role: 'secondary' }),
        ])
        encounterVersion = '7'
        const diagnosisVersion = (diagnosis?.draftVersion ?? 0) + 1
        diagnosis = { confirmation, draftVersion: diagnosisVersion }
        return undefined
      },
    })
    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const csRes = await changesets.handle(url, init)
      if (csRes !== undefined) return csRes
      if (url.pathname === '/api/auth/context') return Response.json(doctorSession)
      if (url.pathname === '/api/his/v1/catalogs/clinical') {
        return Response.json({
          diagnoses,
          laboratory: [],
          medications: [],
          prescriptionConclusionSupported: false,
        })
      }
      if (url.pathname === '/api/his/v1/reference-catalogs/diagnoses') {
        diagnosisQueries.push(url.searchParams.get('query'))
        return Response.json({
          items: [{
            code: 'J10.1',
            display: '流感伴其他呼吸道表现',
            domain: 'diagnosis',
            id: 'diagnosis-influenza',
            sourceLocator: 'concepts[0]',
            status: 'active',
            system: 'http://hl7.org/fhir/sid/icd-10',
            version: '2026',
          }, {
            code: 'I10',
            display: '原发性高血压',
            domain: 'diagnosis',
            id: 'diagnosis:hypertension',
            sourceLocator: 'concepts[1]',
            status: 'active',
            system: 'urn:clinmesh:reference:nhsa-diagnosis',
            version: '2022',
          }],
          page: 1,
          pageSize: 20,
          releaseId: 'reference-http-test-v1',
          total: 2,
        })
      }
      if (url.pathname === '/api/his/v1/doctor/queue') {
        return Response.json({
          items: [{
            registrationNumber: null,
            caseId: 'case-independent-diagnosis',
            encounterId: 'encounter-independent-diagnosis',
            encounterVersion,
            patient,
            presentation: doctorPresentation,
            status: 'revisit-draft',
            taskId: 'task-independent-diagnosis',
            taskVersion: '2',
          }],
          ...pagination(1),
        })
      }
      if (url.pathname === '/api/his/v1/doctor/cases/case-independent-diagnosis') {
        return Response.json({
          registrationNumber: null,
          allergies: [],
          caseId: 'case-independent-diagnosis',
          consultation: { turns: [], version: 1 },
          ...(diagnosis === undefined ? {} : { diagnosis }),
          encounter: {
            id: 'encounter-independent-diagnosis',
            status: 'in-progress',
            versionId: encounterVersion,
          },
          patient,
          presentation: doctorPresentation,
          priorFacts: [{
            clinicalStatus: 'active',
            code: 'R05',
            display: '既往咳嗽',
            id: 'condition-prior-cough',
            recordedDate: '2025-08-24',
          }],
          status: 'revisit-draft',
          taskId: 'task-independent-diagnosis',
          taskVersion: '2',
        })
      }
      if (url.pathname === '/api/his/v1/encounters/encounter-independent-diagnosis/diagnosis/draft') {
        expect(init?.method).toBe('PUT')
        const body = JSON.parse(String(init?.body)) as {
          expectedVersions: Record<string, string>
          input: {
            entries: Array<Omit<DiagnosisDraftEntry, 'referenceConcept'>>
            expectedDraftVersion: number
          }
        }
        expect(body.expectedVersions).toEqual({
          'Encounter/encounter-independent-diagnosis': encounterVersion,
        })
        expect(body.input.expectedDraftVersion).toBe(diagnosis?.draftVersion ?? 0)
        const entries = body.input.entries.map((entry) => {
          const snapshot = draftEntries.find(candidate => (
            candidate.catalogItemId === entry.catalogItemId
          ))?.referenceConcept
          return { ...entry, ...(snapshot === undefined ? {} : { referenceConcept: snapshot }) }
        })
        const nextVersion = (diagnosis?.draftVersion ?? 0) + 1
        diagnosis = {
          ...(diagnosis?.confirmation === undefined ? {} : { confirmation: diagnosis.confirmation }),
          draft: { entries },
          draftVersion: nextVersion,
        }
        return Response.json(commandResponse({ draftVersion: nextVersion }))
      }
      if (url.pathname === '/api/his/v1/doctor/cases/case-independent-diagnosis/recommendations/diagnosis/actions/confirm') {
        expect(init?.method).toBe('POST')
        expect(JSON.parse(String(init?.body))).toEqual({
          expectedVersions: { 'Encounter/encounter-independent-diagnosis': encounterVersion },
          input: { expectedDraftVersion: diagnosis?.draftVersion, resolveExistingDraft: true,
            selections: draftEntries.map(entry => ({ source: 'manual', kind: 'diagnosis', ...entry })) },
        })
        expect(diagnosis?.draft?.entries).toHaveLength(2)
        encounterVersion = '7'
        const diagnosisVersion = (diagnosis?.draftVersion ?? 0) + 1
        diagnosis = { confirmation, draftVersion: diagnosisVersion }
        return Response.json(commandResponse({
          kind: 'diagnosis', draftVersion: diagnosisVersion, encounterVersion, recordIds: [confirmation.id],
        }))
      }
      if (url.pathname === '/api/his/v1/outpatient/cases/case-independent-diagnosis/disease-packs') {
        return Response.json({ evaluatedAt: '2026-08-24T09:00:00+08:00', packs: [], subjectId: 'case-independent-diagnosis', subjectKind: 'outpatient' })
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))
    const user = userEvent.setup()
    const currentActions = () => within(screen.getByRole('region', { name: '当前操作' }))
    async function expandConsultation() {
      await user.click(await currentActions().findByRole('button', { name: '展开问诊记录' }))
      await act(async () => { await vi.dynamicImportSettled() })
      return screen.findByRole('region', { name: '问诊记录' })
    }

    async function collapseConsultation() {
      const panel = screen.getByRole('complementary', { name: '诊室问诊悬浮窗' })
      await user.click(within(panel).getByRole('button', { name: '收起问诊悬浮窗' }))
    }
    render(<WebApp />)
    await waitForRoleWorkspace()

    expect(await screen.findByRole('region', { name: '当前患者' })).toBeTruthy()
    expect(screen.queryByRole('tab', { name: '问诊记录', hidden: true })).toBeNull()
    const consultationDraft = '是否伴有夜间咳嗽？'
    const consultation = await expandConsultation()
    await user.click(within(consultation).getByRole('textbox', { name: '向患者提问' }))
    await user.paste(consultationDraft)
    await collapseConsultation()
    expect(document.querySelector('.clinmesh-card-action [data-consultation-pill]')?.getAttribute('data-consultation-pill-placement')).toBe('action-bar')
    await openRoleWorkspaceTab(user, '检验')
    expect(screen.queryByRole('heading', { name: '用药结论' })).toBeNull()
    expect(screen.queryByLabelText('诊断编码')).toBeNull()
    await openRoleWorkspaceTab(user, '诊断')
    // 同窗连续加入完整诊断组，最后显式完成选择。
    const entry = within(await screen.findByRole('region', { name: '填写诊断' }))
    await user.click(entry.getByRole('button', { name: '添加诊断' }))
    const primaryComposer = within(await screen.findByRole('dialog'))
    fireEvent.change(await primaryComposer.findByRole('textbox', { name: '搜索疾病目录' }), { target: { value: '流感' } })
    await user.click(primaryComposer.getByRole('button', { name: '执行疾病目录搜索' }))
    await waitFor(() => expect(diagnosisQueries).toContain('流感'))
    await user.click(await primaryComposer.findByRole('button', {
      name: '选择 流感伴其他呼吸道表现 J10.1',
    }))
    await user.click(primaryComposer.getByLabelText('诊断备注'))
    await user.paste('结合甲型流感抗原结果。')
    await user.click(primaryComposer.getByRole('button', { name: '加入诊断' }))
    const dialog = screen.getByRole('dialog')
    expect(dialog).toBeTruthy()
    const secondaryComposer = within(dialog)
    fireEvent.change(secondaryComposer.getByRole('textbox', { name: '搜索疾病目录' }), { target: { value: '高血' } })
    await user.click(secondaryComposer.getByRole('button', { name: '执行疾病目录搜索' }))
    await waitFor(() => expect(diagnosisQueries).toContain('高血'))
    await user.click(await secondaryComposer.findByRole('button', {
      name: '选择 原发性高血压 I10',
    }))
    await user.click(secondaryComposer.getByRole('button', { name: '加入诊断' }))
    await user.click(secondaryComposer.getByRole('button', { name: '完成选择' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.queryByRole('button', { name: '保存诊断草稿' })).toBeNull()
    await waitFor(() => {
      const grp = changesets.getChangeset('case-independent-diagnosis')?.groups.find(g => g.groupKind === 'diagnosis-set')
      expect(Array.isArray(grp?.payload.items) ? grp.payload.items : []).toHaveLength(2)
    }, { timeout: 3_000 })
    expect(screen.queryByText('已签批诊断')).toBeNull()
    expect(document.querySelectorAll('.clinmesh-card-action')).toHaveLength(1)
    expect(document.querySelector('[data-changeset-sign-bar] [data-consultation-pill]')?.getAttribute('data-consultation-pill-placement')).toBe('action-bar')
    const signingConsultation = await expandConsultation()
    expect(within(signingConsultation).getByRole('textbox', { name: '向患者提问' })).toHaveProperty('value', consultationDraft)
    await collapseConsultation()
    await user.click(await currentActions().findByRole('button', { name: /^核对(?:门诊病历|处方|无需用药|\d+ 项)/ }))
    await user.click(await screen.findByRole('button', { name: /^签(?:发|署)/ }))
    expect(await screen.findByText(/已签批诊断/)).toBeTruthy()
    expect(document.querySelector('[data-changeset-sign-bar]')).toBeNull()
    expect(document.querySelectorAll('.clinmesh-card-action')).toHaveLength(1)
    expect(document.querySelector('.clinmesh-card-action [data-consultation-pill]')?.getAttribute('data-consultation-pill-placement')).toBe('action-bar')
    const signedConsultation = await expandConsultation()
    expect(within(signedConsultation).getByRole('textbox', { name: '向患者提问' })).toHaveProperty('value', consultationDraft)
    await collapseConsultation()
    const confirmed = within(screen.getByRole('region', { name: '诊断列表' }))
    expect(confirmed.getByText('J10.1')).toBeTruthy()
    expect(screen.getAllByText('流感伴其他呼吸道表现').length).toBeGreaterThan(0)
    expect(confirmed.getByText('I10')).toBeTruthy()
    expect(screen.getAllByText('原发性高血压').length).toBeGreaterThan(0)
    expect(screen.getByRole('region', { name: '填写诊断' })).toBeTruthy()
    expect(confirmed.getByRole('cell', { name: '原发性高血压' })).toBeTruthy()
    await user.click(confirmed.getByRole('button', { name: '核实主诊断 · 流感伴其他呼吸道表现' }))
    const verification = within(await screen.findByRole('dialog'))
    expect(verification.getByLabelText('诊断备注')).toHaveProperty('value', draftEntries[0].note)
    await user.click(verification.getByRole('button', { name: '保存修改' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const pending = within(await screen.findByRole('region', { name: '待签批诊断清单' }))
    await user.click(await pending.findByRole('button', { name: '移除 原发性高血压' }))
    await waitFor(() => {
      const grp = changesets.getChangeset('case-independent-diagnosis')?.groups.find(g => g.groupKind === 'diagnosis-set')
      expect(grp?.payload.items).toEqual([
        expect.objectContaining({ catalogItemId: draftEntries[0].catalogItemId, role: 'primary', note: draftEntries[0].note }),
      ])
    }, { timeout: 3_000 })
    expect((await currentActions().findByRole('button', { name: /^核对(?:门诊病历|处方|无需用药|\d+ 项)/ }) as HTMLButtonElement).disabled).toBe(false)
    await openRoleWorkspaceTab(user, '检验')
    expect(screen.queryByRole('complementary', { name: '病例上下文' })).toBeNull()
    expect(signCount).toBe(1)
  })

  function stubConsultationPatients() {
    let releaseDefaultDetail!: () => void
    const defaultReady = new Promise<void>(resolve => { releaseDefaultDetail = resolve })
    const defaultRequested = vi.fn()
    let releaseFirstPatientAnswer: (() => void) | undefined
    let releaseSecondDetail!: () => void
    const secondReady = new Promise<void>(resolve => { releaseSecondDetail = resolve })
    let releaseQueue!: () => void
    const queueReady = new Promise<void>(resolve => { releaseQueue = resolve })
    const visitNumbers = ['CM-OP-20261020-000123', 'CM-OP-20261020-1000000', 'CM-OP-20261020-1000001']
    const patients = [{
      birthDate: '1981-06-12',
      gender: 'male',
      id: 'patient-wang-xiaoming',
      identifier: 'MZ20260826001',
      name: '王晓明',
      synthetic: true,
      versionId: '1',
    }, {
      birthDate: '1994-11-03',
      gender: 'female',
      id: 'patient-li-jing',
      identifier: 'MZ20260826002',
      name: '李静',
      synthetic: true,
      versionId: '1',
    }, {
      id: 'patient-failed', identifier: 'SYN-PATIENT-FAILED', name: '读取失败合成患者', synthetic: true, versionId: '1',
    }]
    const changesets = createMockChangesetRouter({
      patientIdBySubject: Object.fromEntries(patients.map((patient, index) => [`case-${index + 1}`, patient.id])),
    })
    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const csRes = await changesets.handle(url, init)
      if (csRes !== undefined) return csRes
      if (url.pathname === '/api/auth/context') return Response.json(doctorSession)
      if (url.pathname === '/api/his/v1/catalogs/clinical') {
        return Response.json({
          diagnoses: [],
          laboratory: [],
          medications: [],
          prescriptionConclusionSupported: true,
        })
      }
      if (url.pathname === '/api/his/v1/doctor/queue') {
        await queueReady
        return Response.json({
          items: patients.map((patient, index) => ({
            registrationNumber: visitNumbers[index],
            caseId: `case-${index + 1}`,
            encounterId: `encounter-${index + 1}`,
            encounterVersion: '1',
            patient,
            presentation: {
              ...doctorPresentation,
              chiefComplaint: index === 0 ? '咳嗽、发热三天' : '间断头痛一周',
              summary: index === 0 ? '三天前出现咳嗽伴发热。' : '一周来间断头痛。',
            },
            status: 'first-visit',
            taskId: `task-${index + 1}`,
            taskVersion: '1',
          })),
          ...pagination(3),
        })
      }
      const caseMatch = /^\/api\/his\/v1\/doctor\/cases\/case-(\d)$/.exec(url.pathname)
      if (caseMatch !== null) {
        const index = Number(caseMatch[1]) - 1
        const patient = patients[index]
        if (patient === undefined) throw new Error('Patient fixture was not found')
        if (index === 0) {
          defaultRequested()
          await defaultReady
        }
        if (index === 2) return Response.json({ error: { code: 'WORKFLOW_CONFLICT', message: 'Case read failed' } }, { status: 503 })
        if (index === 1) await secondReady
        return Response.json({
          registrationNumber: visitNumbers[index],
          allergies: [],
          caseId: `case-${index + 1}`,
          consultation: { turns: [], version: 1 },
          encounter: { id: `encounter-${index + 1}`, status: 'in-progress', versionId: '1' },
          laboratoryRequests: { draftVersion: 0, reportingSupported: true, requests: [] },
          patient,
          presentation: {
            ...doctorPresentation,
            chiefComplaint: index === 0 ? '咳嗽、发热三天' : '间断头痛一周',
            summary: index === 0 ? '三天前出现咳嗽伴发热。' : '一周来间断头痛。',
          },
          priorFacts: [],
          status: 'first-visit',
          taskId: `task-${index + 1}`,
          taskVersion: '1',
        })
      }
      const completionMatch = /^\/api\/his\/v1\/encounters\/encounter-(\d)\/completion$/.exec(url.pathname)
      if (completionMatch !== null) {
        return Response.json({
          canComplete: false,
          encounterId: `encounter-${completionMatch[1]}`,
          encounterVersion: '1',
          items: [{ code: 'primary-diagnosis-confirmed', status: 'incomplete', statusText: '待确认诊断', target: 'diagnosis' },
            { code: 'clinical-document-signed', status: 'incomplete', statusText: '待签署病历', target: 'clinical-document' },
            { code: 'required-reports-acknowledged', status: 'complete', statusText: '无需确认报告', target: 'laboratory' },
            { code: 'medication-conclusion-recorded', status: 'incomplete', statusText: '待记录用药结论', target: 'medication-conclusion' },
            { code: 'no-pending-drafts', status: 'complete', statusText: '无待处理项目', target: 'clinical-document' },
            { code: 'disposition-complete', status: 'incomplete', statusText: '待填写处置', target: 'clinical-document' },
            { code: 'follow-up-complete', status: 'incomplete', statusText: '待填写随访', target: 'clinical-document' }],
        })
      }
      if (url.pathname === '/api/his/v1/encounters/encounter-1/actions/ask-consultation-question') {
        return new Promise<Response>(resolve => {
          releaseFirstPatientAnswer = () => resolve(Response.json({
            error: {
              code: 'WORKFLOW_CONFLICT',
              message: 'The first patient Consultation Record changed',
            },
          }, { status: 409 }))
        })
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))
    return {
      changesets, visitNumbers, releaseQueue, defaultRequested, releaseDefaultDetail,
      releaseFirstPatientAnswer: () => releaseFirstPatientAnswer?.(),
      releaseSecondDetail,
    }
  }

  it.each(['fast', 'slow'])('keeps the selected patient when the default detail arrives late with a %s queue', async speed => {
    const { releaseQueue, defaultRequested, releaseDefaultDetail, releaseSecondDetail, visitNumbers } = stubConsultationPatients()
    const user = userEvent.setup()
    if (speed === 'fast') releaseQueue()
    releaseSecondDetail()
    render(<WebApp />)
    await screen.findByRole('button', { name: '用户菜单' })
    if (speed === 'slow') {
      const toggle = await screen.findByRole('button', { name: '收起队列' })
      expect(toggle.getAttribute('aria-expanded')).toBe('true')
      expect(screen.queryByRole('button', { name: '选择病例 李静' })).toBeNull()
      releaseQueue()
    }
    await waitFor(() => expect(defaultRequested).toHaveBeenCalled())
    await user.click(await screen.findByRole('button', { name: '选择病例 李静' }))
    await screen.findByRole('heading', { name: '李静' })
    await act(async () => { releaseDefaultDetail() })
    const banner = within(screen.getByRole('region', { name: '当前患者' }))
    expect(banner.getByRole('heading', { name: '李静' })).toBeTruthy()
    expect(banner.getByText(visitNumbers[1]!)).toBeTruthy()
    expect(banner.queryByText('王晓明')).toBeNull()
  })

  it('keeps each patient clinical record while aligning the consultation workbench', async () => {
    const questionText = '什么时候开始不舒服？'
    const { changesets, visitNumbers, releaseQueue, releaseDefaultDetail, releaseFirstPatientAnswer, releaseSecondDetail } = stubConsultationPatients()
    releaseDefaultDetail()
    const user = userEvent.setup()
    const writeClipboard = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
    render(<WebApp />)
    await screen.findByRole('button', { name: '用户菜单' })
    // 用户菜单已就绪时，展开的队列仍可能在加载，不能根据病例按钮缺失推断队列收起。
    const toggle = await screen.findByRole('button', { name: '收起队列' })
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.queryByRole('button', { name: '选择病例 李静' })).toBeNull()
    releaseQueue()
    expect(await screen.findByRole('button', { name: '选择病例 李静' })).toBeTruthy()

    expect(await screen.findByRole('tab', { name: '病历' })).toBeTruthy()
    const queueRegion = await screen.findByRole('complementary', { name: '候诊队列' })
    expect(within(queueRegion).getByRole('tab', { name: '在诊' })).toBeTruthy()
    expect(within(queueRegion).getByRole('tab', { name: '待诊' })).toBeTruthy()
    expect(within(queueRegion).getByRole('tab', { name: '完诊' })).toBeTruthy()
    expect(screen.queryByRole('tab', { name: '当前诊疗' })).toBeNull()
    expect(within(queueRegion).getByRole('button', { name: '选择病例 王晓明' })).toBeTruthy()
    const patientBanner = screen.getByRole('region', { name: '当前患者' })
    const flow = screen.getByRole('list', { name: '办理流程' })
    expect(flow.querySelector('[aria-current="step"]')?.textContent).toBe('接诊')
    expect(within(patientBanner).getByText(visitNumbers[0]!)).toBeTruthy()
    const firstHeaderCopy = within(patientBanner).getByRole('button', { name: `复制门诊号 ${visitNumbers[0]}` })
    await user.click(firstHeaderCopy)
    expect(writeClipboard).toHaveBeenLastCalledWith(visitNumbers[0])
    expect(within(patientBanner).getByRole('img', { name: '王晓明 患者' })).toBeTruthy()
    expect(screen.queryByRole('complementary', { name: '病例上下文' })).toBeNull()
    expect(screen.queryByRole('button', { name: '收起右侧边栏' })).toBeNull()
    expect(within(patientBanner).queryByRole('button', { name: /^完诊清单/ })).toBeNull()
    await user.click(await screen.findByRole('button', { name: '完诊核对 2/7' }))
    const stackCompletion = await screen.findByRole('region', { name: '完诊清单' })
    expect(within(stackCompletion).getAllByRole('listitem')).toHaveLength(7)
    expect(within(stackCompletion).getAllByRole('button')).toHaveLength(5)
    expect(within(stackCompletion).getByText('无需确认报告')).toBeTruthy()
    await user.click(within(screen.getByRole('region', { name: '完诊操作' })).getByRole('button', { name: '返回' }))
    const consultation = within(await openRoleConsultationWindow(user))
    fireEvent.change(consultation.getByRole('textbox', { name: '向患者提问' }), { target: { value: questionText } })
    await user.click(consultation.getByRole('button', { name: '向患者提问' }))
    expect((await consultation.findByRole('button', {
      name: '正在等待患者回答',
    }) as HTMLButtonElement).disabled).toBe(true)
    await user.click(within(queueRegion).getByRole('button', { name: '选择病例 李静' }))
    expect(screen.queryByRole('region', { name: '当前患者' })).toBeNull()
    expect(flow.querySelector('[aria-current="step"]')).toBeNull()
    expect(within(flow).queryByText(/已完成/)).toBeNull()
    expect(firstHeaderCopy.isConnected).toBe(false)
    expect(screen.queryByText('门诊号已复制')).toBeNull()
    await act(async () => { releaseSecondDetail() })
    expect(await screen.findByRole('heading', { name: '李静' })).toBeTruthy()
    expect(flow.querySelector('[aria-current="step"]')?.textContent).toBe('接诊')
    await user.click(within(screen.getByRole('region', { name: '当前患者' })).getByRole('button', { name: `复制门诊号 ${visitNumbers[1]}` }))
    expect(writeClipboard).toHaveBeenLastCalledWith(visitNumbers[1])
    expect(screen.queryByRole('button', { name: '正在等待患者回答' })).toBeNull()
    await act(async () => {
      releaseFirstPatientAnswer()
      await Promise.resolve()
    })
    expect(screen.getByRole('heading', { name: '李静' })).toBeTruthy()
    expect(screen.queryByText('操作冲突')).toBeNull()
    await user.click(within(queueRegion).getByRole('button', { name: '选择病例 王晓明' }))
    await openRoleWorkspaceTab(user, '病历')
    const history = screen.getByLabelText('现病史') as HTMLTextAreaElement
    const displayedExam = (screen.getByLabelText('体格检查') as HTMLTextAreaElement).value
    expect(displayedExam.length).toBeGreaterThan(0)
    fireEvent.change(history, { target: { value: '患者三天前受凉后出现咳嗽、发热。' } })
    await user.click(within(queueRegion).getByRole('button', { name: '选择病例 李静' }))
    await user.click(await within(queueRegion).findByRole('button', { name: '选择病例 王晓明' }))

    expect((await screen.findByLabelText('现病史') as HTMLTextAreaElement).value)
      .toBe('患者三天前受凉后出现咳嗽、发热。')
    expect(screen.queryByRole('button', { name: '保存病历草稿' })).toBeNull()
    expect(await screen.findByRole('button', { name: /^核对(?:门诊病历|处方|无需用药|\d+ 项)/ })).toBeTruthy()
    expect(screen.queryByText(/草稿版本|版本 \d/)).toBeNull()
    await openRoleWorkspaceTab(user, '诊断')
    await user.click(await screen.findByRole('button', { name: /^核对(?:门诊病历|处方|无需用药|\d+ 项)/ }))
    await waitFor(() => expect(changesets.getChangeset('case-1')?.groups.find(group => group.groupKind === 'clinical-note')?.payload).toMatchObject({
      chiefComplaint: '咳嗽、发热三天',
      presentIllness: '患者三天前受凉后出现咳嗽、发热。',
      physicalExamination: displayedExam,
    }))
    const copyBeforeFailedRead = within(screen.getByRole('region', { name: '当前患者' })).getByRole('button', { name: /^复制门诊号/ })
    await user.click(within(queueRegion).getByRole('button', { name: '选择病例 读取失败合成患者' }))
    expect(await screen.findByText('诊疗服务不可用')).toBeTruthy()
    expect(screen.queryByRole('region', { name: '当前患者' })).toBeNull()
    expect(flow.querySelector('[aria-current="step"]')).toBeNull()
    expect(within(flow).queryByText(/已完成/)).toBeNull()
    expect(copyBeforeFailedRead.isConnected).toBe(false)
  }, 15_000)

  it('completes an eligible Encounter from the action bar and converts it to read-only', async () => {
    window.history.replaceState(null, '', '/consultation')
    const patient = {
      birthDate: '1990-05-10',
      gender: 'male',
      id: 'patient-completion',
      identifier: 'CM-SYN-COMPLETION-001',
      name: '合成患者周明',
      synthetic: true,
      versionId: '1',
    }
    const diagnosis = {
      confirmation: {
        confirmedAt: '2026-08-24T09:00:00+08:00',
        entries: [{
          catalogItemId: 'diagnosis-influenza',
          code: 'J10.1',
          conditionId: 'condition-completion-primary',
          conditionVersion: '1',
          display: '流感伴其他呼吸道表现',
          role: 'primary' as const,
          system: 'http://hl7.org/fhir/sid/icd-10',
        }],
        id: 'diagnosis-confirmation-completion',
        provenanceId: 'provenance-diagnosis-completion',
      },
      draftVersion: 2,
    }
    const noMedication = {
      authoredAt: '2026-08-24T09:00:00+08:00',
      authoredByActorId: 'actor-outpatient-doctor',
      authoredByPractitionerRoleId: 'practitioner-role-outpatient-doctor',
      id: 'no-medication-completion',
      version: 1,
    }
    const signedDocument = {
      bundleId: 'bundle-completion',
      compositionId: 'composition-completion',
      compositionVersion: '1',
      content: structuredClinicalDocument,
      documentId: 'document-completion',
      provenanceId: 'provenance-document-completion',
      revisionNumber: 1,
      signedAt: '2026-08-24T09:00:00+08:00',
    }
    const completionItems = [{
      code: 'primary-diagnosis-confirmed',
      status: 'complete',
      statusText: '已确认主诊断',
      target: 'diagnosis',
    }, {
      code: 'clinical-document-signed',
      status: 'complete',
      statusText: '已签署结构化病历',
      target: 'clinical-document',
    }, {
      code: 'required-reports-acknowledged',
      status: 'complete',
      statusText: '必要报告已全部确认已阅',
      target: 'laboratory',
    }, {
      code: 'medication-conclusion-recorded',
      status: 'complete',
      statusText: '已记录用药结论',
      target: 'medication-conclusion',
    }, {
      code: 'no-pending-drafts',
      status: 'complete',
      statusText: '无未处理临床草稿',
      target: 'clinical-document',
    }, {
      code: 'disposition-complete',
      status: 'complete',
      statusText: '已完善处置',
      target: 'clinical-document',
    }, {
      code: 'follow-up-complete',
      status: 'complete',
      statusText: '已完善随访安排',
      target: 'clinical-document',
    }] as const
    let completed = false
    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/auth/context') return Response.json(doctorSession)
      if (url.pathname === '/api/his/v1/catalogs/clinical') {
        return Response.json({
          diagnoses: [],
          laboratory: [],
          medications: [],
          prescriptionConclusionSupported: true,
        })
      }
      if (url.pathname === '/api/his/v1/doctor/queue') {
        return Response.json({
          items: completed ? [] : [{
            registrationNumber: null,
            caseId: 'case-completion',
            encounterId: 'encounter-completion',
            encounterVersion: '2',
            patient,
            presentation: doctorPresentation,
            status: 'first-visit',
            taskId: 'task-completion',
            taskVersion: '1',
          }],
          ...pagination(completed ? 0 : 1),
        })
      }
      if (url.pathname === '/api/his/v1/doctor/cases/case-completion') {
        return Response.json({
          registrationNumber: null,
          allergies: [],
          caseId: 'case-completion',
          clinicalDocument: {
            draft: {
              ...structuredClinicalDocument,
              updatedAt: '2026-08-24T08:55:00+08:00',
              version: 1,
            },
            signed: [signedDocument],
          },
          consultation: {
            turns: [],
            version: 1,
          },
          diagnosis,
          encounter: {
            id: 'encounter-completion',
            status: completed ? 'completed' : 'in-progress',
            versionId: completed ? '3' : '2',
          },
          laboratoryRequests: {
            draftVersion: 0,
            reportingSupported: true,
            requests: [],
          },
          medicationConclusion: {
            draftVersion: 1,
            noMedication,
          },
          patient,
          presentation: doctorPresentation,
          priorFacts: [],
          status: 'first-visit',
          taskId: 'task-completion',
          taskVersion: '1',
        })
      }
      if (url.pathname === '/api/his/v1/encounters/encounter-completion/completion') {
        return Response.json({
          canComplete: !completed,
          encounterId: 'encounter-completion',
          encounterVersion: completed ? '3' : '2',
          items: completionItems,
        })
      }
      if (url.pathname === '/api/his/v1/encounters/encounter-completion/actions/complete') {
        expect(init?.method).toBe('POST')
        expect(JSON.parse(String(init?.body))).toEqual({
          expectedVersions: { 'Encounter/encounter-completion': '2' },
          input: {},
        })
        completed = true
        return Response.json(commandResponse({
          completedAt: '2026-08-24T09:00:00+08:00',
          encounterId: 'encounter-completion',
          encounterVersion: '3',
          status: 'completed',
        }))
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)

    expect(await screen.findByRole('complementary', { name: '候诊队列' })).toBeTruthy()
    expect(await screen.findByRole('region', { name: '当前患者' })).toBeTruthy()
    expect(await screen.findByRole('region', { name: '当前患者' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: '病历', hidden: true })).toBeTruthy()
    expect(screen.getByRole('tab', { name: '诊断', hidden: true })).toBeTruthy()
    expect(screen.getByRole('tab', { name: '处方', hidden: true })).toBeTruthy()
    expect(screen.getByRole('tab', { name: '检验', hidden: true })).toBeTruthy()
    const trigger = await screen.findByRole('button', { name: '完诊核对 7/7' })
    // 完诊入口与完整清单共用底部操作栏。
    expect(trigger.closest('[role="region"][aria-label="当前操作"]')).not.toBeNull()
    expect(within(screen.getByRole('region', { name: '当前患者' })).queryByRole('button', { name: /^完诊核对 \d/ })).toBeNull()
    await user.click(trigger)
    const completion = await screen.findByRole('region', { name: '完诊操作' })
    expect(within(completion).getByRole('list', { name: '完诊条件' }).children).toHaveLength(5)
    await user.click(within(completion).getByRole('button', { name: '签署并完诊' }))

    expect(await screen.findByText('已完诊 · 病例只读')).toBeTruthy()
    expect(within(screen.getByRole('complementary', { name: '候诊队列' })).queryByRole('button', { name: /^选择病例 / })).toBeNull()
    expect(within(screen.getByRole('complementary', { name: '候诊队列' })).getByRole('tab', { name: '在诊' }).textContent).toBe('在诊')
    expect(screen.queryByRole('button', { name: '向患者提问' })).toBeNull()
    expect(screen.queryByRole('button', { name: '提交病历修订' })).toBeNull()
    expect(screen.queryByRole('button', { name: '撤回处方' })).toBeNull()
    expect(screen.queryByRole('button', { name: '签署并完诊' })).toBeNull()
    await openRoleWorkspaceTab(user, '处方')
    expect(await screen.findByText('已确认无需用药')).toBeTruthy()
    await openRoleWorkspaceTab(user, '病历')
    expect(screen.queryByRole('heading', { name: '签署历史' })).toBeNull()
    expect(screen.getByText(structuredClinicalDocument.historyOfPresentIllness)).toBeTruthy()
  })

  it('shows the server diagnosis primary validation error in the doctor workspace', async () => {
    window.history.replaceState(null, '', '/consultation')
    const patient = {
      birthDate: '1990-05-10',
      gender: 'male',
      id: 'patient-diagnosis-validation',
      identifier: 'CM-SYN-DIAGNOSIS-002',
      name: '合成患者周明',
      synthetic: true,
      versionId: '1',
    }
    const changesets = createMockChangesetRouter({
      patientIdBySubject: { 'case-diagnosis-validation': patient.id },
      initialBySubject: {
        'case-diagnosis-validation': [
          createMockChangesetGroup({
            groupKind: 'diagnosis-set',
            payload: { items: [{ rowId: 'diag-1', catalogItemId: 'diagnosis-influenza', role: 'primary' }] },
          }),
        ],
      },
      onSign: () => Response.json({
        error: {
          code: 'DIAGNOSIS_PRIMARY_REQUIRED',
          message: 'Exactly one primary diagnosis is required',
        },
      }, { status: 409 }),
    })
    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const csRes = await changesets.handle(url, init)
      if (csRes !== undefined) return csRes
      if (url.pathname === '/api/auth/context') return Response.json(doctorSession)
      if (url.pathname === '/api/his/v1/catalogs/clinical') {
        return Response.json({
          diagnoses: [{
            code: 'J10.1',
            id: 'diagnosis-influenza',
            nameEn: 'Influenza with respiratory manifestations',
            nameZh: '流感伴其他呼吸道表现',
            system: 'http://hl7.org/fhir/sid/icd-10',
            version: 1,
          }],
          laboratory: [],
          medications: [],
          prescriptionConclusionSupported: true,
        })
      }
      if (url.pathname === '/api/his/v1/doctor/queue') {
        return Response.json({
          items: [{
            registrationNumber: null,
            caseId: 'case-diagnosis-validation',
            encounterId: 'encounter-diagnosis-validation',
            encounterVersion: '6',
            patient,
            presentation: doctorPresentation,
            status: 'revisit-draft',
            taskId: 'task-diagnosis-validation',
            taskVersion: '2',
          }],
          ...pagination(1),
        })
      }
      if (url.pathname === '/api/his/v1/doctor/cases/case-diagnosis-validation') {
        return Response.json({
          registrationNumber: null,
          allergies: [],
          caseId: 'case-diagnosis-validation',
          consultation: { turns: [], version: 1 },
          encounter: {
            id: 'encounter-diagnosis-validation',
            status: 'in-progress',
            versionId: '6',
          },
          patient,
          presentation: doctorPresentation,
          priorFacts: [],
          status: 'revisit-draft',
          taskId: 'task-diagnosis-validation',
          taskVersion: '2',
        })
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)

    await openRoleWorkspaceTab(user, '诊断')
    await user.click(await screen.findByRole('button', { name: /^核对(?:门诊病历|处方|无需用药|\d+ 项)/ }))
    await user.click(await screen.findByRole('button', { name: /^签(?:发|署)/ }))
    expect(await screen.findByText('必须且只能选择一个主诊断。')).toBeTruthy()
  })

  it('groups medication package variants, saves and issues a controlled prescription, withdraws it, and confirms no medication', async () => {
    window.history.replaceState(null, '', '/consultation')
    const patient = {
      birthDate: '1990-05-10',
      gender: 'male',
      id: 'patient-prescription-conclusion',
      identifier: 'CM-SYN-PRESCRIPTION-001',
      name: '合成患者周明',
      synthetic: true,
      versionId: '1',
    }
    const referenceMedication = {
      allowedRouteCodes: ['PO'] as const,
      approvalNumber: '国药准字H20260001',
      brandName: null,
      code: 'H20260001',
      defaultRouteCode: 'PO' as const,
      dosageForm: '胶囊剂',
      genericName: '磷酸奥司他韦胶囊',
      id: 'medication-product-oseltamivir-a',
      manufacturer: '合成制药有限公司',
      packageDescription: '10粒/盒',
      sourceLocator: 'products[1]',
      status: 'active',
      strength: '75 mg',
      system: 'https://www.nmpa.gov.cn/datasearch/home-index.html',
      version: '2026-08',
    } as const
    const secondReferenceMedication = {
      ...referenceMedication,
      approvalNumber: '国药准字H20260002',
      code: 'H20260002',
      id: 'medication-product-oseltamivir-b',
      manufacturer: '另一合成制药有限公司',
      sourceLocator: 'products[2]',
    } as const
    const referenceMedicationPackageVariant = {
      ...referenceMedication,
      id: 'medication-product-oseltamivir-a-12',
      packageDescription: '12粒/盒',
      sourceLocator: 'products[1].packages[2]',
    } as const
    const draftItem = {
      catalogItemId: referenceMedicationPackageVariant.id,
      courseDays: 5,
      doseText: '75 mg',
      frequencyCode: 'BID',
      quantity: 10,
      referenceProduct: { ...referenceMedicationPackageVariant, allowedRouteCodes: ['PO' as const] },
      routeCode: 'PO' as const,
    }
    const { referenceProduct: _referenceProduct, ...submittedDraftItem } = draftItem
    const issuedItem = {
      ...draftItem,
      display: '磷酸奥司他韦胶囊',
      medicationRequestId: 'medication-request-oseltamivir-1',
      medicationRequestVersion: '1',
    }
    const issuedPrescription = {
      authoredAt: '2026-08-24T09:00:00+08:00',
      authoredByPractitionerRoleId: 'practitioner-role-outpatient-doctor',
      id: 'prescription-independent-1',
      items: [issuedItem],
      number: 'CM-RX-20260824-0001',
      status: 'signed' as const,
      version: 1,
    }
    const withdrawal = {
      id: 'prescription-withdrawal-1',
      prescriptionId: issuedPrescription.id,
      version: 1,
      withdrawnAt: '2026-08-24T09:00:00+08:00',
      withdrawnByActorId: 'actor-outpatient-doctor',
      withdrawnByPractitionerRoleId: 'practitioner-role-outpatient-doctor',
    }
    const noMedication = {
      authoredAt: '2026-08-24T09:00:00+08:00',
      authoredByActorId: 'actor-outpatient-doctor',
      authoredByPractitionerRoleId: 'practitioner-role-outpatient-doctor',
      id: 'no-medication-conclusion-1',
      version: 1,
    }
    const medicationQueries: Array<string | null> = []
    let draftDeletionRequests = 0
    let medicationConclusion: DoctorCaseDetail['medicationConclusion']
    const changesets = createMockChangesetRouter({
      patientIdBySubject: { 'case-prescription-conclusion': patient.id },
      onEdit: (input) => {
        if (input.edits.some(edit => edit.groupKind === 'prescription-sheet' && edit.action === 'discard-group')) {
          draftDeletionRequests += 1
        }
        return undefined
      },
      onSign: (_input, selectedGroups) => {
        if (selectedGroups.some(g => g.groupKind === 'prescription-sheet')) {
          medicationConclusion = { draftVersion: 4, prescription: issuedPrescription }
        }
        if (selectedGroups.some(g => g.groupKind === 'medication-conclusion')) {
          medicationConclusion = { ...medicationConclusion, draftVersion: 5, noMedication }
        }
        return undefined
      },
    })
    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const csRes = await changesets.handle(url, init)
      if (csRes !== undefined) return csRes
      if (url.pathname === '/api/auth/context') return Response.json(doctorSession)
      if (url.pathname === '/api/his/v1/catalogs/clinical') {
        return Response.json({
          diagnoses: [],
          laboratory: [],
          medications: [{
            allowedCombinationIds: ['medication-oseltamivir'],
            allowedCourseDays: [5],
            allowedDoseTexts: ['75 mg'],
            allowedFrequencyCodes: ['BID'],
            allowedQuantities: [10],
            allowedRouteCodes: ['PO'],
            defaultCourseDays: 5,
            defaultDoseText: '75 mg',
            defaultFrequencyCode: 'BID',
            defaultQuantity: 10,
            defaultRouteCode: 'PO',
            id: 'medication-oseltamivir',
            nameEn: 'Oseltamivir phosphate capsules',
            nameZh: '磷酸奥司他韦胶囊',
            priceFen: 1_680,
            version: 1,
          }],
          prescriptionConclusionSupported: true,
        })
      }
      if (url.pathname === '/api/his/v1/reference-catalogs/medications') {
        medicationQueries.push(url.searchParams.get('query'))
        return Response.json({
          items: [referenceMedication, referenceMedicationPackageVariant, secondReferenceMedication],
          page: 1,
          pageSize: 20,
          releaseId: 'reference-http-test-v1',
          total: 3,
        })
      }
      if (url.pathname === '/api/his/v1/doctor/queue') {
        return Response.json({
          items: [{
            registrationNumber: null,
            caseId: 'case-prescription-conclusion',
            encounterId: 'encounter-prescription-conclusion',
            encounterVersion: '6',
            patient,
            presentation: doctorPresentation,
            status: 'revisit-draft',
            taskId: 'task-prescription-conclusion',
            taskVersion: '2',
          }],
          ...pagination(1),
        })
      }
      if (url.pathname === '/api/his/v1/doctor/cases/case-prescription-conclusion') {
        return Response.json({
          registrationNumber: null,
          allergies: [],
          caseId: 'case-prescription-conclusion',
          consultation: { turns: [], version: 1 },
          clinicalDocument: prerequisiteSatisfiedOutpatientSlice.clinicalDocument,
          diagnosis: {
            confirmation: {
              confirmedAt: '2026-08-24T09:00:00+08:00',
              entries: [{
                catalogItemId: 'diagnosis-influenza',
                code: 'J10.1',
                conditionId: 'condition-influenza-1',
                conditionVersion: '1',
                display: '流感伴其他呼吸道表现',
                role: 'primary',
                system: 'http://hl7.org/fhir/sid/icd-10',
              }],
              id: 'diagnosis-confirmation-prescription-1',
              provenanceId: 'provenance-diagnosis-prescription-1',
            },
            draftVersion: 2,
          },
          encounter: {
            id: 'encounter-prescription-conclusion',
            status: 'in-progress',
            versionId: '6',
          },
          ...(medicationConclusion === undefined ? {} : { medicationConclusion }),
          patient,
          presentation: doctorPresentation,
          priorFacts: [],
          status: 'revisit-draft',
          taskId: 'task-prescription-conclusion',
          taskVersion: '2',
        })
      }
      if (url.pathname === '/api/his/v1/encounters/encounter-prescription-conclusion/prescription/draft') {
        if (init?.method === 'DELETE') {
          draftDeletionRequests += 1
          expect(JSON.parse(String(init.body))).toEqual({
            expectedVersions: { 'Encounter/encounter-prescription-conclusion': '6' },
            input: { expectedDraftVersion: 1 },
          })
          medicationConclusion = { draftVersion: 2 }
          return Response.json(commandResponse({ draftVersion: 2 }))
        }
        expect(init?.method).toBe('PUT')
        const expectedDraftVersion = medicationConclusion?.draftVersion ?? 0
        expect(JSON.parse(String(init?.body))).toEqual({
          expectedVersions: { 'Encounter/encounter-prescription-conclusion': '6' },
          input: { expectedDraftVersion, items: [submittedDraftItem] },
        })
        const draftVersion = expectedDraftVersion + 1
        medicationConclusion = { draft: { items: [draftItem] }, draftVersion }
        return Response.json(commandResponse({ draftVersion }))
      }
      if (url.pathname === '/api/his/v1/doctor/cases/case-prescription-conclusion/recommendations/prescription/actions/confirm') {
        expect(init?.method).toBe('POST')
        expect(JSON.parse(String(init?.body))).toEqual({
          expectedVersions: { 'Encounter/encounter-prescription-conclusion': '6' },
          input: { expectedDraftVersion: 3, resolveExistingDraft: true, selections: [{ source: 'manual', kind: 'prescription', ...draftItem }] },
        })
        medicationConclusion = { draftVersion: 4, prescription: issuedPrescription }
        return Response.json(commandResponse({
          kind: 'prescription', draftVersion: 4, encounterVersion: '6', recordIds: [issuedPrescription.id],
        }))
      }
      if (url.pathname === '/api/his/v1/prescriptions/prescription-independent-1/actions/withdraw') {
        expect(init?.method).toBe('POST')
        expect(JSON.parse(String(init?.body))).toEqual({
          expectedVersions: { 'MedicationRequest/medication-request-oseltamivir-1': '1' },
          input: { expectedPrescriptionVersion: 1 },
        })
        medicationConclusion = {
          draftVersion: 4,
          prescription: {
            ...issuedPrescription,
            status: 'withdrawn',
            version: 2,
            withdrawal,
          },
        }
        return Response.json(commandResponse({
          medicationRequests: [{ id: issuedItem.medicationRequestId, version: '2' }],
          prescriptionId: issuedPrescription.id,
          prescriptionVersion: 2,
          status: 'withdrawn',
          withdrawal,
        }))
      }
      if (url.pathname === '/api/his/v1/encounters/encounter-prescription-conclusion/medication-conclusion/actions/confirm-no-medication') {
        expect(init?.method).toBe('POST')
        expect(JSON.parse(String(init?.body))).toEqual({
          expectedVersions: { 'Encounter/encounter-prescription-conclusion': '6' },
          input: { expectedDraftVersion: 4 },
        })
        medicationConclusion = {
          ...medicationConclusion,
          draftVersion: 5,
          noMedication,
        }
        return Response.json(commandResponse({ draftVersion: 5, noMedication }))
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)

    await openRoleWorkspaceTab(user, '处方')
    expect(screen.queryByLabelText('剂量')).toBeNull()
    // 弹窗合同：药品目录检索、包装选择与剂量填写在同一次「添加药品」弹窗内完成；默认展示「本院药房」，检索国家参考目录需显式切换。
    await user.click(await screen.findByRole('button', { name: '添加药品' }))
    const medicationComposer = within(await screen.findByRole('dialog'))
    expect(medicationComposer.getByRole('tab', { name: '本院药房' }).getAttribute('aria-selected')).toBe('true')
    await user.click(medicationComposer.getByRole('tab', { name: '国家参考目录' }))
    await user.type(await medicationComposer.findByRole('textbox', { name: '搜索药品目录' }), '奥司')
    await user.click(medicationComposer.getByRole('button', { name: '执行药品目录搜索' }))
    await waitFor(() => expect(medicationQueries).toContain('奥司'))
    expect(medicationComposer.queryByText('2 个包装')).toBeNull()
    expect(medicationComposer.getAllByRole('combobox', { name: /^包装 / })).toHaveLength(2)
    expect(medicationComposer.queryByText(/^合成制药有限公司 · /)).toBeNull()
    // 弹窗内同为单行紧凑行：厂家等完整注册事实保留在行级悬停提示。
    const rowTitles = medicationComposer.getAllByRole('listitem').map(row => row.getAttribute('title') ?? '')
    expect(rowTitles.filter(title => title.startsWith('合成制药有限公司 · '))).toHaveLength(1)
    expect(rowTitles.some(title => title.startsWith('另一合成制药有限公司 · '))).toBe(true)
    await waitFor(() => expect((medicationComposer.getByRole('combobox', { name: '包装 磷酸奥司他韦胶囊 合成制药有限公司' }) as HTMLButtonElement).disabled).toBe(false))
    act(() => medicationComposer.getByRole('combobox', { name: '包装 磷酸奥司他韦胶囊 合成制药有限公司' }).focus())
    await user.keyboard('{Enter}')
    await user.click(await screen.findByRole('option', { name: '12粒/盒' }))
    await user.click(medicationComposer.getByRole('button', {
      name: '选择 磷酸奥司他韦胶囊 75 mg 12粒/盒 合成制药有限公司 国药准字H20260001',
    }))
    const dose = await medicationComposer.findByLabelText('剂量')
    const frequency = medicationComposer.getByLabelText('频次')
    const course = medicationComposer.getByLabelText('疗程')
    const quantity = medicationComposer.getByLabelText('数量')
    await user.type(dose, '75 mg')
    await user.type(frequency, 'BID')
    await user.clear(course)
    await user.type(course, '5')
    await user.clear(quantity)
    await user.type(quantity, '10')
    expect(medicationComposer.queryByRole('button', { name: '保存处方草稿' })).toBeNull()
    await user.click(medicationComposer.getByRole('button', { name: '加入处方' }))
    expect(screen.getByRole('dialog')).toBeTruthy()
    await user.click(medicationComposer.getByRole('button', { name: '完成选择' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => {
      const rxGrp = changesets.getChangeset('case-prescription-conclusion')?.groups.find(g => g.groupKind === 'prescription-sheet')
      expect(rxGrp?.payload.items).toEqual([
        expect.objectContaining({ ...submittedDraftItem }),
      ])
    }, { timeout: 3_000 })
    await user.click(screen.getByRole('button', { name: '删除草稿' }))
    const deleteDialog = await screen.findByRole('alertdialog', { name: '确认删除处方草稿' })
    expect(draftDeletionRequests).toBe(0)
    expect(within(deleteDialog).getByText('磷酸奥司他韦胶囊')).toBeTruthy()
    await user.click(within(deleteDialog).getByRole('button', { name: '确认删除' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog', { name: '确认删除处方草稿' })).toBeNull())
    await waitFor(() => expect(draftDeletionRequests).toBe(1))
    // 弹窗合同：重开弹窗即重置为「本院药房」及初始检索，切换至「国家参考目录」后再次选择 12 粒包装。
    await user.click(screen.getByRole('button', { name: '添加药品' }))
    const reopenedComposer = within(await screen.findByRole('dialog'))
    expect(reopenedComposer.getByRole('tab', { name: '本院药房' }).getAttribute('aria-selected')).toBe('true')
    await user.click(reopenedComposer.getByRole('tab', { name: '国家参考目录' }))
    await user.type(await reopenedComposer.findByRole('textbox', { name: '搜索药品目录' }), '奥司')
    await user.click(reopenedComposer.getByRole('button', { name: '执行药品目录搜索' }))
    await waitFor(() => expect((reopenedComposer.getByRole('combobox', { name: '包装 磷酸奥司他韦胶囊 合成制药有限公司' }) as HTMLButtonElement).disabled).toBe(false))
    expect(reopenedComposer.getByRole('combobox', { name: '包装 磷酸奥司他韦胶囊 合成制药有限公司' }).textContent).not.toContain('12粒/盒')
    act(() => reopenedComposer.getByRole('combobox', { name: '包装 磷酸奥司他韦胶囊 合成制药有限公司' }).focus())
    await user.keyboard('{Enter}')
    await user.click(await screen.findByRole('option', { name: '12粒/盒' }))
    await user.click(await reopenedComposer.findByRole('button', {
      name: '选择 磷酸奥司他韦胶囊 75 mg 12粒/盒 合成制药有限公司 国药准字H20260001',
    }))
    await user.type(await reopenedComposer.findByLabelText('剂量'), '75 mg')
    await user.type(reopenedComposer.getByLabelText('频次'), 'BID')
    await user.clear(reopenedComposer.getByLabelText('疗程'))
    await user.type(reopenedComposer.getByLabelText('疗程'), '5')
    await user.clear(reopenedComposer.getByLabelText('数量'))
    await user.type(reopenedComposer.getByLabelText('数量'), '10')
    await user.click(reopenedComposer.getByRole('button', { name: '加入处方' }))
    expect(screen.getByRole('dialog')).toBeTruthy()
    await user.click(reopenedComposer.getByRole('button', { name: '完成选择' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await user.click(await screen.findByRole('button', { name: /^核对(?:门诊病历|处方|无需用药|\d+ 项)/ }))
    await user.click(await screen.findByRole('button', { name: /^签(?:发|署)/ }))
    expect(await screen.findByText('已开具')).toBeTruthy()
    expect(screen.getByText(/CM-RX-20260824-0001/)).toBeTruthy()
    expect(screen.queryByRole('combobox', { name: '药品' })).toBeNull()

    await user.click(screen.getByRole('button', { name: '撤回处方' }))
    const dialog = await screen.findByRole('alertdialog', { name: '确认撤回处方' })
    expect(within(dialog).getByText('CM-RX-20260824-0001')).toBeTruthy()
    expect(within(dialog).getByText('已开具')).toBeTruthy()
    await user.click(within(dialog).getByRole('button', { name: '确认撤回' }))
    expect(await screen.findByText('已撤回')).toBeTruthy()

    await user.click(screen.getByRole('button', { name: '无需用药' }))
    await user.click(await screen.findByRole('button', { name: /^核对(?:门诊病历|处方|无需用药|\d+ 项)/ }))
    await user.click(await screen.findByRole('button', { name: /^签(?:发|署)/ }))
    expect(await screen.findByText('已确认无需用药')).toBeTruthy()
  }, 20_000)

  it('keeps the prescription draft visible when controlled issuance is rejected', async () => {
    window.history.replaceState(null, '', '/consultation')
    const patient = {
      birthDate: '1990-05-10',
      gender: 'male',
      id: 'patient-prescription-conflict',
      identifier: 'CM-SYN-PRESCRIPTION-002',
      name: '合成患者周明',
      synthetic: true,
      versionId: '1',
    }
    const draftItem = {
      catalogItemId: 'medication-oseltamivir',
      courseDays: 5,
      doseText: '75 mg',
      frequencyCode: 'BID',
      quantity: 10,
      routeCode: 'PO' as const,
    }
    const changesets = createMockChangesetRouter({
      patientIdBySubject: { 'case-prescription-conflict': patient.id },
      initialBySubject: {
        'case-prescription-conflict': [
          createMockChangesetGroup({
            groupKind: 'prescription-sheet',
            payload: { items: [{ rowId: 'rx-conflict-1', ...draftItem }] },
          }),
        ],
      },
      onSign: () => Response.json({
        error: {
          code: 'CATALOG_CONFLICT',
          message: 'The confirmed diagnosis does not allow medication-oseltamivir',
        },
      }, { status: 409 }),
    })
    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const csRes = await changesets.handle(url, init)
      if (csRes !== undefined) return csRes
      if (url.pathname === '/api/auth/context') return Response.json(doctorSession)
      if (url.pathname === '/api/his/v1/catalogs/clinical') {
        return Response.json({
          diagnoses: [],
          laboratory: [],
          medications: [{
            allowedCombinationIds: ['medication-oseltamivir'],
            allowedCourseDays: [5],
            allowedDoseTexts: ['75 mg'],
            allowedFrequencyCodes: ['BID'],
            allowedQuantities: [10],
            allowedRouteCodes: ['PO'],
            defaultCourseDays: 5,
            defaultDoseText: '75 mg',
            defaultFrequencyCode: 'BID',
            defaultQuantity: 10,
            defaultRouteCode: 'PO',
            id: 'medication-oseltamivir',
            nameEn: 'Oseltamivir phosphate capsules',
            nameZh: '磷酸奥司他韦胶囊',
            priceFen: 1_680,
            version: 1,
          }],
          prescriptionConclusionSupported: true,
        })
      }
      if (url.pathname === '/api/his/v1/doctor/queue') {
        return Response.json({
          items: [{
            registrationNumber: null,
            caseId: 'case-prescription-conflict',
            encounterId: 'encounter-prescription-conflict',
            encounterVersion: '6',
            patient,
            presentation: doctorPresentation,
            status: 'revisit-draft',
            taskId: 'task-prescription-conflict',
            taskVersion: '2',
          }],
          ...pagination(1),
        })
      }
      if (url.pathname === '/api/his/v1/doctor/cases/case-prescription-conflict') {
        return Response.json({
          registrationNumber: null,
          ...prerequisiteSatisfiedOutpatientSlice,
          allergies: [{ code: 'OSELTAMIVIR', display: '磷酸奥司他韦过敏' }],
          caseId: 'case-prescription-conflict',
          consultation: { turns: [], version: 1 },
          encounter: {
            id: 'encounter-prescription-conflict',
            status: 'in-progress',
            versionId: '6',
          },
          patient,
          presentation: doctorPresentation,
          priorFacts: [],
          status: 'revisit-draft',
          taskId: 'task-prescription-conflict',
          taskVersion: '2',
        })
      }
      if (url.pathname === '/api/his/v1/reference-catalogs/medications') {
        return Response.json({
          items: [], page: 1, pageSize: 20, releaseId: 'reference-http-test-v1', total: 0,
        })
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)

    await openRoleWorkspaceTab(user, '处方')
    await user.click(await screen.findByRole('button', { name: /^核对(?:门诊病历|处方|无需用药|\d+ 项)/ }))
    expect(await screen.findByText('磷酸奥司他韦胶囊 · 75 mg · 频次 BID · 途径 PO · 数量 10 · 疗程 5 天')).toBeTruthy()
    await user.click(await screen.findByRole('button', { name: /^签(?:发|署)/ }))
    expect(await screen.findByRole('alert')).toBeTruthy()
    // 签批被拒后待签批条目仍在，剂量详情在「编辑」弹窗内展示。
    expect(screen.getAllByText('磷酸奥司他韦胶囊').length).toBeGreaterThan(0)
    await user.click(screen.getByRole('button', { name: '编辑 磷酸奥司他韦胶囊' }))
    const draftComposer = within(await screen.findByRole('dialog'))
    expect(draftComposer.getByRole('combobox', { name: '剂量' }).textContent).toContain('75 mg')
    expect(draftComposer.getByRole('combobox', { name: '频次' }).textContent).toContain('每日两次')
    expect(draftComposer.getByRole('combobox', { name: '疗程' }).textContent).toContain('5 天')
    expect(draftComposer.getByRole('combobox', { name: '数量' }).textContent).toContain('10')
  })

  it('previews clinical signing and completes the Encounter before medication payment', async () => {
    window.history.replaceState(null, '', '/consultation')
    let signed = false
    const patient = {
      birthDate: '1990-05-10',
      gender: 'male',
      id: 'patient-1',
      identifier: 'CM-SYN-001',
      name: '合成患者周明',
      synthetic: true,
      versionId: '1',
    }
    const expectedVersions = {
      'Condition/condition-1': '1',
      'Encounter/encounter-1': '6',
      'MedicationRequest/medication-request-1': '1',
      'Task/task-doctor-1': '2',
    }
    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/auth/context') return Response.json(doctorSession)
      if (url.pathname === '/api/his/v1/catalogs/clinical') {
        return Response.json({
          laboratory: [],
          medications: [{
            allowedCombinationIds: [],
            allowedCourseDays: [5],
            allowedDoseTexts: ['75 mg'],
            allowedFrequencyCodes: ['BID'],
            allowedQuantities: [10],
            allowedRouteCodes: ['PO'],
            defaultCourseDays: 5,
            defaultDoseText: '75 mg',
            defaultFrequencyCode: 'BID',
            defaultQuantity: 10,
            defaultRouteCode: 'PO',
            id: 'medication-oseltamivir',
            nameEn: 'Oseltamivir capsules',
            nameZh: '磷酸奥司他韦胶囊',
            priceFen: 7600,
            version: 1,
          }],
          prescriptionConclusionSupported: true,
        })
      }
      if (url.pathname === '/api/his/v1/doctor/queue') {
        return Response.json({
          items: signed ? [] : [{
            registrationNumber: null,
            caseId: 'case-1',
            diagnosticReportId: 'diagnostic-report-1',
            encounterId: 'encounter-1',
            encounterVersion: '6',
            patient,
            presentation: doctorPresentation,
            status: 'revisit-draft',
            taskId: 'task-doctor-1',
            taskVersion: '2',
            triage: doctorTriage,
          }],
          ...pagination(signed ? 0 : 1),
        })
      }
      if (url.pathname === '/api/his/v1/doctor/cases/case-1') {
        return Response.json({
          registrationNumber: null,
          allergies: [],
          caseId: 'case-1',
          drafts: {
            document: {
              assessment: '甲型流感，生命体征稳定。',
              composition: { id: 'composition-draft-1', resourceType: 'Composition' },
              medicationRequestIds: ['medication-request-1'],
              plan: '口服抗病毒药物，对症处理，必要时复诊。',
              version: 1,
            },
            prescription: {
              id: 'prescription-1',
              items: [{
                doseText: '75 mg',
                frequencyCode: 'BID',
                medicationId: 'medication-oseltamivir',
                medicationRequestId: 'medication-request-1',
                quantity: 10,
                routeCode: 'PO',
                versionId: '1',
              }],
              number: 'CM-RX-20260824-0001',
              status: 'draft',
              version: 1,
            },
            revisit: {
              conditionId: 'condition-1',
              conditionVersion: '1',
              diagnosis: { code: 'J10.1', display: '甲型流感' },
              version: 1,
            },
          },
          encounter: {
            id: 'encounter-1',
            status: signed ? 'completed' : 'in-progress',
            versionId: signed ? '7' : '6',
          },
          patient,
          presentation: doctorPresentation,
          priorFacts: [],
          report: {
            id: 'diagnostic-report-1',
            results: [{ code: '80382-5', interpretation: 'POS', value: true }],
            status: 'final',
          },
          status: signed ? 'awaiting-medication-payment' : 'revisit-draft',
          taskId: 'task-doctor-1',
          taskVersion: signed ? '3' : '2',
          triage: doctorTriage,
        })
      }
      if (url.pathname === '/api/his/v1/encounters/encounter-1/actions/preview-sign') {
        const body = JSON.parse(String(init?.body)) as {
          expectedVersions: Record<string, string>
          input: unknown
        }
        expect(body).toEqual({
          expectedVersions,
          input: {
            expectedDraftVersions: {
              documentDraft: 1,
              prescription: 1,
              revisitDraft: 1,
            },
          },
        })
        return Response.json(commandResponse({
          commitToken: 'clinical-sign-token-123456',
          expiresAt: '2026-08-24T08:05:00.000Z',
          medicationTotalFen: 7600,
          previewId: 'clinical-sign-preview-1',
          summary: {
            diagnosis: { code: 'J10.1', display: '甲型流感' },
            document: {
              assessment: '甲型流感，生命体征稳定。',
              plan: '口服抗病毒药物，对症处理，必要时复诊。',
            },
            medications: [{
              medicationId: 'medication-oseltamivir',
              medicationRequestId: 'medication-request-1',
              nameEn: 'Oseltamivir capsules',
              nameZh: '磷酸奥司他韦胶囊',
              quantity: 10,
              subtotalFen: 7600,
              unitPriceFen: 760,
            }],
          },
        }))
      }
      if (url.pathname === '/api/his/v1/encounters/encounter-1/actions/sign-and-complete') {
        const body = JSON.parse(String(init?.body)) as {
          expectedVersions: Record<string, string>
          input: unknown
        }
        expect(body).toEqual({
          expectedVersions,
          input: {
            commitToken: 'clinical-sign-token-123456',
            previewId: 'clinical-sign-preview-1',
          },
        })
        signed = true
        return Response.json(commandResponse({
          bundleId: 'bundle-1',
          chargeItemId: 'charge-medication-1',
          compositionId: 'composition-1',
          encounterId: 'encounter-1',
          encounterVersion: '7',
          provenanceId: 'provenance-1',
          status: 'awaiting-medication-payment',
        }))
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)

    await openRoleWorkspaceTab(user, '诊断')
    await user.click(await screen.findByRole('button', { name: '预览签署' }))
    expect(await screen.findByRole('heading', { name: '签署预览' })).toBeTruthy()
    expect(screen.getByText('J10.1 · 甲型流感')).toBeTruthy()
    expect(screen.getAllByText('¥76.00').length).toBeGreaterThan(0)
    await user.click(screen.getByRole('button', { name: '确认签署并完诊' }))

    expect(await screen.findByText('已完诊')).toBeTruthy()
    expect(screen.getByText('待药品缴费')).toBeTruthy()
  })

  it('recovers a structured draft, preserves unsaved input through a conflict and signs without completing the Encounter', async () => {
    window.history.replaceState(null, '', '/consultation')
    let document = structuredClinicalDocument
    let saveAttempt = 0
    let signed = false
    let resolveConflictingSave: ((response: Response) => void) | undefined
    const conflictingSave = new Promise<Response>(resolve => {
      resolveConflictingSave = resolve
    })
    const patient = {
      birthDate: '1990-05-10',
      gender: 'male',
      id: 'patient-1',
      identifier: 'CM-SYN-001',
      name: '合成患者周明',
      synthetic: true,
      versionId: '1',
    }
    const initialNoteGroup = createMockChangesetGroup({
      groupKind: 'clinical-note',
      payload: {
        chiefComplaint: structuredClinicalDocument.chiefComplaint,
        presentIllness: structuredClinicalDocument.historyOfPresentIllness,
        pastHistory: structuredClinicalDocument.priorMedicalHistory,
        physicalExamination: structuredClinicalDocument.physicalExamination,
        auxiliaryExamination: structuredClinicalDocument.auxiliaryExamination,
        assessment: structuredClinicalDocument.assessment,
        disposition: structuredClinicalDocument.disposition,
        followUp: structuredClinicalDocument.followUp,
      },
    })
    const changesets = createMockChangesetRouter({
      patientIdBySubject: { 'case-1': patient.id },
      initialBySubject: { 'case-1': [initialNoteGroup] },
      onEdit: () => {
        saveAttempt += 1
        if (saveAttempt === 1) {
          return conflictingSave
        }
        return undefined
      },
      onSign: (_input, selectedGroups) => {
        const noteGrp = selectedGroups.find(g => g.groupKind === 'clinical-note')
        expect(noteGrp?.payload.assessment).toBe('复核并合并并发编辑后的最终评估。')
        document = { ...structuredClinicalDocument, assessment: String(noteGrp?.payload.assessment ?? '') }
        signed = true
        return undefined
      },
    })
    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const csRes = await changesets.handle(url, init)
      if (csRes !== undefined) return csRes
      if (url.pathname === '/api/auth/context') return Response.json(doctorSession)
      if (url.pathname === '/api/his/v1/catalogs/clinical') {
        return Response.json({
          laboratory: [],
          medications: [],
          prescriptionConclusionSupported: true,
        })
      }
      if (url.pathname === '/api/his/v1/doctor/queue') {
        return Response.json({
          items: [{
            registrationNumber: null,
            caseId: 'case-1',
            encounterId: 'encounter-1',
            encounterVersion: '1',
            patient,
            presentation: doctorPresentation,
            status: 'first-visit',
            taskId: 'task-doctor-1',
            taskVersion: '1',
            triage: doctorTriage,
          }],
          ...pagination(1),
        })
      }
      if (url.pathname === '/api/his/v1/doctor/cases/case-1') {
        return Response.json({
          registrationNumber: null,
          allergies: [],
          caseId: 'case-1',
          clinicalDocument: {
            signed: signed ? [{
              bundleId: 'bundle-structured-1',
              compositionId: 'composition-structured-1',
              compositionVersion: '1',
              content: document,
              documentId: 'document-structured-1',
              provenanceId: 'provenance-structured-1',
              revisionNumber: 1,
              signedAt: '2026-08-24T09:00:00+08:00',
            }] : [],
          },
          consultation: { turns: [], version: 1 },
          encounter: { id: 'encounter-1', status: 'in-progress', versionId: '1' },
          patient,
          presentation: doctorPresentation,
          priorFacts: [],
          status: 'first-visit',
          taskId: 'task-doctor-1',
          taskVersion: '1',
          triage: doctorTriage,
        })
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)

    const recoveredForm = await screen.findByRole('form', { name: '结构化病历' })
    await waitFor(() => {
      expect((within(recoveredForm).getByLabelText('评估') as HTMLTextAreaElement).value)
        .toBe(structuredClinicalDocument.assessment)
    })
    expect((within(recoveredForm).getByLabelText('主诉') as HTMLTextAreaElement).value)
      .toBe(structuredClinicalDocument.chiefComplaint)
    expect((within(recoveredForm).getByLabelText('现病史') as HTMLTextAreaElement).value)
      .toBe(structuredClinicalDocument.historyOfPresentIllness)
    await user.click(within(recoveredForm).getByRole('button', { name: '家族史' }))
    expect((within(recoveredForm).getByLabelText('家族史') as HTMLTextAreaElement).value).toBe('')
    expect((within(recoveredForm).getByLabelText('过敏史') as HTMLTextAreaElement).value).toBe('')
    expect((within(recoveredForm).getByLabelText('体格检查') as HTMLTextAreaElement).value)
      .toBe(structuredClinicalDocument.physicalExamination)
    expect((within(recoveredForm).getByLabelText('处置') as HTMLTextAreaElement).value)
      .toBe(structuredClinicalDocument.disposition)
    expect((within(recoveredForm).getByLabelText('随访') as HTMLTextAreaElement).value)
      .toBe(structuredClinicalDocument.followUp)

    const assessmentField = within(recoveredForm).getByLabelText('评估')
    await user.clear(assessmentField)
    await user.type(assessmentField, '本工作站准备保存的评估。')
    fireEvent.blur(assessmentField)

    await act(async () => {
      resolveConflictingSave?.(Response.json({
        error: {
          code: 'WORKFLOW_CONFLICT',
          message: 'The Clinical Document draft version has changed',
        },
      }, { status: 409 }))
    })
    expect(await screen.findByText('操作冲突')).toBeTruthy()
    const refreshedForm = await screen.findByRole('form', { name: '结构化病历' })
    expect((within(refreshedForm).getByLabelText('评估') as HTMLTextAreaElement).value)
      .toBe('本工作站准备保存的评估。')

    const retryAssessment = within(refreshedForm).getByLabelText('评估')
    await user.clear(retryAssessment)
    await user.type(retryAssessment, '复核并合并并发编辑后的最终评估。')
    fireEvent.blur(retryAssessment)
    expect(changesets.getChangeset('case-1')?.groups.find(group => group.groupKind === 'clinical-note')?.payload.assessment).toBe(structuredClinicalDocument.assessment)
    await user.click(await screen.findByRole('button', { name: '核对后重试保存' }))
    await waitFor(() => {
      const grp = changesets.getChangeset('case-1')?.groups.find(g => g.groupKind === 'clinical-note')
      expect(grp?.payload.assessment).toBe('复核并合并并发编辑后的最终评估。')
    })
    await user.click(await screen.findByRole('button', { name: /^核对(?:门诊病历|处方|无需用药|\d+ 项)/ }))
    await user.click(await screen.findByRole('button', { name: /^签(?:发|署)/ }))

    expect(await screen.findByRole('heading', { name: '门诊病历已签署' })).toBeTruthy()
    expect(screen.getByText('复核并合并并发编辑后的最终评估。')).toBeTruthy()
    expect(screen.getByRole('button', { name: '修改病历' })).toBeTruthy()
    expect(screen.queryByText('已完诊 · 病例只读')).toBeNull()
    expect(screen.queryByRole('heading', { name: '签署历史' })).toBeNull()
  })

  it('binds a Clinical Document revision confirmation to its previewed source version', async () => {
    window.history.replaceState(null, '', '/consultation')
    let caseDetailRequests = 0
    let clinicalRevisionRequest: unknown
    const legacyRevisionPaths: string[] = []
    const patient = {
      birthDate: '1990-05-10',
      gender: 'male',
      id: 'patient-1',
      identifier: 'CM-SYN-001',
      name: '合成患者周明',
      synthetic: true,
      versionId: '1',
    }
    let signedDocuments = [{
      bundleId: 'bundle-structured-1',
      compositionId: 'composition-structured-1',
      compositionVersion: '1',
      content: structuredClinicalDocument,
      documentId: 'document-structured-1',
      provenanceId: 'provenance-structured-1',
      revisionNumber: 1,
      signedAt: '2026-08-24T09:00:00+08:00',
    }, {
      bundleId: 'bundle-structured-2',
      compositionId: 'composition-structured-2',
      compositionVersion: '1',
      content: revisedStructuredClinicalDocument,
      documentId: 'document-structured-2',
      provenanceId: 'provenance-structured-2',
      revisionNumber: 2,
      revisionOfCompositionId: 'composition-structured-1',
      revisionReason: '检验结果回报后修订诊断与处置。',
      signedAt: '2026-08-24T09:10:00+08:00',
    }]
    const changesets = createMockChangesetRouter({
      patientIdBySubject: { 'case-1': patient.id },
      onSign: (_input, selectedGroups) => {
        const noteGrp = selectedGroups.find(g => g.groupKind === 'clinical-note')
        clinicalRevisionRequest = noteGrp?.payload
        return Response.json({
          error: {
            code: 'WORKFLOW_CONFLICT',
            conflict: {
              currentStatus: 'superseded',
              owner: 'clinical-document',
              resource: 'Composition/composition-structured-2',
            },
            message: 'The Clinical Document is superseded; only the latest version can be revised',
          },
        }, { status: 409 })
      },
    })
    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const csRes = await changesets.handle(url, init)
      if (csRes !== undefined) return csRes
      if (url.pathname === '/api/auth/context') return Response.json(doctorSession)
      if (url.pathname === '/api/his/v1/catalogs/clinical') {
        return Response.json({
          laboratory: [],
          medications: [],
          prescriptionConclusionSupported: true,
        })
      }
      if (url.pathname === '/api/his/v1/doctor/queue') {
        return Response.json({
          items: [{
            registrationNumber: null,
            caseId: 'case-1',
            diagnosticReportId: 'diagnostic-report-1',
            encounterId: 'encounter-1',
            encounterVersion: '5',
            patient,
            presentation: doctorPresentation,
            status: 'awaiting-revisit',
            taskId: 'task-doctor-1',
            taskVersion: '1',
            triage: doctorTriage,
          }],
          ...pagination(1),
        })
      }
      if (url.pathname.endsWith('/clinical-document/revisions')) {
        legacyRevisionPaths.push(url.pathname)
      }
      if (url.pathname === '/api/his/v1/doctor/cases/case-1') {
        caseDetailRequests += 1
        return Response.json({
          registrationNumber: null,
          allergies: [],
          caseId: 'case-1',
          clinicalDocument: { signed: signedDocuments },
          consultation: { turns: [], version: 1 },
          encounter: { id: 'encounter-1', status: 'in-progress', versionId: '5' },
          patient,
          presentation: doctorPresentation,
          priorFacts: [],
          status: 'awaiting-revisit',
          taskId: 'task-doctor-1',
          taskVersion: '1',
          triage: doctorTriage,
        })
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))
    const user = userEvent.setup()
    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false, staleTime: Infinity },
      },
    })
    render(
      <QueryClientProvider client={queryClient}>
        <DoctorWorkspace locale="zh-CN" session={doctorSession} />
      </QueryClientProvider>,
    )

    expect(await screen.findByRole('heading', { name: '签署历史' })).toBeTruthy()
    expect(screen.getByText('第 1 次签署')).toBeTruthy()
    expect(screen.getByText('第 2 次签署')).toBeTruthy()
    expect(screen.getAllByText(structuredClinicalDocument.assessment).length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('第 2 次签署').closest('summary')?.textContent).toContain('检验结果回报后修订诊断与处置。')
    await user.click(screen.getByRole('button', { name: '修改病历' }))
    expect(screen.queryByRole('button', { name: '提交病历修订' })).toBeNull()

    const assessmentInput = await screen.findByLabelText<HTMLTextAreaElement>('评估')
    await waitFor(() => {
      expect(assessmentInput.disabled).toBe(false)
      expect(assessmentInput.value).toBe(revisedStructuredClinicalDocument.assessment)
    })
    await user.click(screen.getByRole('button', { name: '家族史' }))
    await user.click(screen.getByLabelText('家族史'))
    await user.paste('父亲患高血压。')
    await user.click(screen.getByLabelText('过敏史'))
    await user.paste('青霉素用药后皮疹。')
    await user.clear(assessmentInput)
    await user.paste('修订后明确为甲型流感轻症。')
    expect(assessmentInput.value).toBe('修订后明确为甲型流感轻症。')
    fireEvent.blur(assessmentInput)
    await waitFor(() => {
      const grp = changesets.getChangeset('case-1')?.groups.find(g => g.groupKind === 'clinical-note')
      expect(grp?.payload.assessment).toBe('修订后明确为甲型流感轻症。')
    })

    signedDocuments = [...signedDocuments, {
      bundleId: 'bundle-structured-concurrent',
      compositionId: 'composition-structured-concurrent',
      compositionVersion: '1',
      content: {
        ...revisedStructuredClinicalDocument,
        assessment: '另一工作站已提交的并发修订。',
      },
      documentId: 'document-structured-concurrent',
      provenanceId: 'provenance-structured-concurrent',
      revisionNumber: 3,
      revisionOfCompositionId: 'composition-structured-2',
      revisionReason: '并发修订。',
      signedAt: '2026-08-24T09:20:00+08:00',
    }]
    await queryClient.invalidateQueries({ queryKey: ['doctor-case'] })
    await waitFor(() => expect(caseDetailRequests).toBeGreaterThan(1))
    await user.click(await screen.findByRole('button', { name: /^核对(?:门诊病历|处方|无需用药|\d+ 项)/ }))
    await user.click(await screen.findByRole('button', { name: /^签(?:发|署)/ }))

    await waitFor(() => {
      expect(clinicalRevisionRequest).toMatchObject({
        assessment: '修订后明确为甲型流感轻症。',
        familyHistory: '父亲患高血压。',
        allergyHistory: '青霉素用药后皮疹。',
      })
    })
    expect(legacyRevisionPaths).toEqual([])
    expect(await screen.findByText(
      '病历当前状态为“已被后续版本替代”。请刷新后重新确认。',
    )).toBeTruthy()
    expect(screen.queryByText(
      'The Clinical Document is superseded; only the latest version can be revised',
    )).toBeNull()
  })

  it('searches completed cases with controlled patient, date, and diagnosis filters and shows the empty state', async () => {
    window.history.replaceState(null, '', '/consultation')
    const listRequests: URL[] = []
    stubDoctorCompletedCaseLibrary({
      list: { items: [], ...pagination(0) },
      onListRequest: url => listRequests.push(url),
    })
    const user = userEvent.setup()
    render(<WebApp />)

    await user.click(await screen.findByRole('tab', { name: '完诊' }))
    expect(await screen.findByText('未找到已完诊病例')).toBeTruthy()

    await user.click(screen.getByRole('button', { name: '筛选' }))
    await user.type(screen.getByLabelText('患者 ID'), 'patient-synthetic-1')
    await user.type(screen.getByLabelText('完诊开始日期'), '2026-08-01')
    await user.type(screen.getByLabelText('完诊结束日期'), '2026-08-24')
    await user.click(screen.getByRole('combobox', { name: '诊断' }))
    await user.click(await screen.findByRole('option', { name: '流感伴其他呼吸道表现 · J10.1' }))
    await user.click(screen.getByRole('button', { name: '检索病例' }))

    await waitFor(() => expect(listRequests.length).toBeGreaterThanOrEqual(2))
    expect(Object.fromEntries(listRequests.at(-1)?.searchParams ?? [])).toEqual({
      completedFrom: '2026-08-01',
      completedTo: '2026-08-24',
      diagnosisCatalogItemId: 'diagnosis-influenza-a',
      page: '1',
      pageSize: '20',
      patientId: 'patient-synthetic-1',
    })
    expect(screen.getByText('请调整筛选条件后重试。')).toBeTruthy()
  })

  it('opens long completed case facts and preserves the server timeline in read-only details', async () => {
    window.history.replaceState(null, '', '/consultation')
    const longPatientName = '合成患者欧阳晨曦阿依古丽娜扎诸葛明远司马清和上官云舒测试长姓名'
    const longAssessment = '患者持续高热伴咽痛，结合流行病学接触史、甲型流感抗原结果及完整查体，当前生命体征稳定，未见呼吸衰竭或其他重症危险征象；已详细告知居家隔离、补液、体温监测、复诊时限与需要立即就医的危险表现。'
    const patient = {
      birthDate: '1988-03-16',
      gender: 'female',
      id: 'patient-completed-1',
      identifier: 'CM-SYN-COMPLETED-001',
      name: longPatientName,
      synthetic: true,
      versionId: '2',
    } as const
    const diagnosisEntry = {
      catalogItemId: 'diagnosis-influenza-a',
      code: 'J10.1',
      conditionId: 'condition-completed-1',
      conditionVersion: '1',
      display: '流感伴其他呼吸道表现',
      note: '结合抗原结果与临床表现。',
      role: 'primary',
      system: 'http://hl7.org/fhir/sid/icd-10',
    } as const
    const detail = {
      caseId: 'case-completed-1',
      clinicalDocuments: [{
        bundleId: 'bundle-completed-1',
        compositionId: 'composition-completed-1',
        compositionVersion: '1',
        content: {
          ...structuredClinicalDocument,
          assessment: longAssessment,
        },
        correctionSupported: true,
        documentId: 'document-completed-1',
        provenanceId: 'provenance-completed-1',
        revisionNumber: 1,
        signedAt: '2026-08-24T08:20:00+08:00',
      }],
      completedAt: '2026-08-24T09:00:00+08:00',
      consultation: {
        turns: [{
          actorId: null, practitionerId: null, id: 'legacy-question', kind: 'text',
          messageText: '症状何时开始？', personaRevision: null,
          recordedAt: '2026-08-24T08:05:00+08:00', reportReference: null,
          sequence: 1, source: 'legacy-question-answer', speaker: 'doctor',
        }, {
          actorId: null, practitionerId: null, id: 'legacy-answer', kind: 'text',
          messageText: '症状自前日晚间开始，最高体温 38.7 摄氏度，并伴有持续咽痛、乏力及同住家属近期流感样症状。', personaRevision: null,
          recordedAt: '2026-08-24T08:05:00+08:00', reportReference: null,
          sequence: 2, source: 'legacy-question-answer', speaker: 'patient',
        }], version: 3,
      },
      diagnosis: {
        confirmedAt: '2026-08-24T08:30:00+08:00',
        entries: [diagnosisEntry],
        id: 'diagnosis-confirmation-completed-1',
        provenanceId: 'provenance-diagnosis-completed-1',
        revisionNumber: 1,
      },
      encounter: { id: 'encounter-completed-1', status: 'completed', versionId: '6' },
      examinationRequests: [],
      imagingRequests: [],
      pathologyRequests: [],
      laboratoryRequests: [],
      medicationConclusion: {
        noMedication: {
          authoredAt: '2026-08-24T08:40:00+08:00',
          authoredByActorId: 'actor-outpatient-doctor',
          authoredByPractitionerRoleId: 'practitioner-role-outpatient-doctor',
          id: 'no-medication-completed-1',
          version: 1,
        },
        prescription: {
          authoredAt: '2026-08-24T08:35:00+08:00',
          authoredByPractitionerRoleId: 'practitioner-role-outpatient-doctor',
          id: 'prescription-completed-1',
          items: [{
            catalogItemId: 'medication-oseltamivir',
            courseDays: 5,
            display: '磷酸奥司他韦胶囊',
            doseText: '75 mg',
            frequencyCode: 'BID',
            medicationRequestId: 'medication-request-completed-1',
            medicationRequestVersion: '2',
            quantity: 10,
            routeCode: 'PO',
          }],
          number: 'RX-COMPLETED-001',
          status: 'withdrawn',
          version: 2,
          withdrawalSupported: false,
          withdrawal: {
            id: 'prescription-withdrawal-completed-1',
            prescriptionId: 'prescription-completed-1',
            version: 1,
            withdrawnAt: '2026-08-24T08:38:00+08:00',
            withdrawnByActorId: 'actor-outpatient-doctor',
            withdrawnByPractitionerRoleId: 'practitioner-role-outpatient-doctor',
          },
        },
      },
      patient,
      timeline: [{
        kind: 'consultation-recorded',
        occurredAt: '2026-08-24T08:05:00+08:00',
        reference: 'ConsultationRecord/consultation-record-completed-1',
        relatedReferences: ['Encounter/encounter-completed-1'],
      }, {
        kind: 'clinical-document-signed',
        occurredAt: '2026-08-24T08:20:00+08:00',
        reference: 'Composition/composition-completed-1',
        relatedReferences: ['Bundle/bundle-completed-1'],
      }, {
        kind: 'diagnosis-confirmed',
        occurredAt: '2026-08-24T08:30:00+08:00',
        reference: 'DiagnosisConfirmation/diagnosis-confirmation-completed-1',
        relatedReferences: ['Condition/condition-completed-1'],
      }, {
        kind: 'prescription-issued',
        occurredAt: '2026-08-24T08:35:00+08:00',
        reference: 'Prescription/prescription-completed-1',
        relatedReferences: ['MedicationRequest/medication-request-completed-1'],
      }, {
        kind: 'prescription-withdrawn',
        occurredAt: '2026-08-24T08:38:00+08:00',
        reference: 'PrescriptionWithdrawal/prescription-withdrawal-completed-1',
        relatedReferences: ['Prescription/prescription-completed-1'],
      }, {
        kind: 'no-medication-confirmed',
        occurredAt: '2026-08-24T08:40:00+08:00',
        reference: 'NoMedicationConclusion/no-medication-completed-1',
        relatedReferences: [],
      }, {
        kind: 'encounter-completed',
        occurredAt: '2026-08-24T09:00:00+08:00',
        reference: 'Encounter/encounter-completed-1',
        relatedReferences: [],
      }],
    } satisfies DoctorCompletedCaseDetail
    stubDoctorCompletedCaseLibrary({
      detail,
      list: {
        items: [{
          caseId: detail.caseId,
          completedAt: detail.completedAt,
          encounterId: detail.encounter.id,
          encounterVersion: detail.encounter.versionId,
          patient,
          primaryDiagnosis: diagnosisEntry,
        }],
        ...pagination(1),
      },
    })
    const user = userEvent.setup()
    render(<WebApp />)

    await user.click(await screen.findByRole('tab', { name: '完诊' }))
    expect(await screen.findByText(longPatientName)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: `查看病例 ${longPatientName}` }))

    expect(await screen.findByRole('heading', { name: '已完诊病例详情' })).toBeTruthy()
    expect(screen.getByText('只读详情')).toBeTruthy()
    expect(screen.getByText(longAssessment)).toBeTruthy()
    expect(screen.queryByText('家族史', { exact: true })).toBeNull()
    expect(screen.queryByText('过敏史', { exact: true })).toBeNull()
    expect(screen.getByText('处方号 RX-COMPLETED-001')).toBeTruthy()
    expect(screen.getByText('已确认无需用药')).toBeTruthy()
    expect(screen.queryByText('Composition/composition-completed-1')).toBeNull()
    for (const name of ['保存病历草稿', '提交病历修订', '确认已阅', '撤回处方', '签署并完诊']) {
      expect(screen.queryByRole('button', { name })).toBeNull()
    }
    await user.click(screen.getByRole('tab', { name: /数据血缘与审计/ }))
    await user.click(await screen.findByRole('radio', { name: '全链路审计轴 & 原始问诊' }))
    const timeline = await screen.findByRole('region', { name: '诊疗时间线' })
    expect(within(timeline).getAllByRole('listitem').map(item => item.textContent)).toEqual([
      expect.stringContaining('记录问诊'),
      expect.stringContaining('签署病历'),
      expect.stringContaining('确认诊断'),
      expect.stringContaining('开具处方'),
      expect.stringContaining('撤回处方'),
      expect.stringContaining('确认无需用药'),
      expect.stringContaining('完成门诊接诊'),
    ])
  })

  it('withdraws a paid undispensed prescription from its completed case', async () => {
    window.history.replaceState(null, '', '/consultation')
    const patient = {
      birthDate: '1988-03-16',
      gender: 'female',
      id: 'patient-completed-paid-1',
      identifier: 'CM-SYN-PAID-001',
      name: '合成患者已收费处方',
      synthetic: true,
      versionId: '2',
    } as const
    const prescription = {
      authoredAt: '2026-08-24T08:35:00+08:00',
      authoredByPractitionerRoleId: 'practitioner-role-outpatient-doctor',
      id: 'prescription-completed-paid-1',
      items: [{
        catalogItemId: 'medication-oseltamivir',
        courseDays: 5,
        display: '磷酸奥司他韦胶囊',
        doseText: '75 mg',
        frequencyCode: 'BID',
        medicationRequestId: 'medication-request-completed-paid-1',
        medicationRequestVersion: '2',
        quantity: 10,
        routeCode: 'PO' as const,
      }],
      number: 'RX-COMPLETED-PAID-001',
      status: 'paid' as const,
      version: 2,
    }
    const withdrawal = {
      id: 'prescription-withdrawal-completed-paid-1',
      prescriptionId: prescription.id,
      version: 1,
      withdrawnAt: '2026-08-24T09:05:00+08:00',
      withdrawnByActorId: 'actor-outpatient-doctor',
      withdrawnByPractitionerRoleId: 'practitioner-role-outpatient-doctor',
    }
    let activeDetail: DoctorCaseDetail = {
      registrationNumber: null,
      allergies: [],
      caseId: 'case-completed-paid-1',
      consultation: { turns: [], version: 1 },
      encounter: { id: 'encounter-completed-paid-1', status: 'completed', versionId: '6' },
      medicationConclusion: { draftVersion: 3, prescription },
      patient,
      presentation: doctorPresentation,
      priorFacts: [],
      status: 'completed',
      taskId: 'task-completed-paid-1',
      taskVersion: '2',
    }
    let completedDetail: DoctorCompletedCaseDetail = {
      caseId: activeDetail.caseId,
      clinicalDocuments: [],
      completedAt: '2026-08-24T09:00:00+08:00',
      encounter: {
        id: activeDetail.encounter.id,
        status: 'completed',
        versionId: activeDetail.encounter.versionId,
      },
      examinationRequests: [],
      imagingRequests: [],
      pathologyRequests: [],
      laboratoryRequests: [],
      medicationConclusion: {
        prescription: { ...prescription, withdrawalSupported: true },
      },
      patient,
      timeline: [{
        kind: 'encounter-completed',
        occurredAt: '2026-08-24T09:00:00+08:00',
        reference: `Encounter/${activeDetail.encounter.id}`,
        relatedReferences: [],
      }],
    }
    let withdrawalRequest: unknown
    stubDoctorCompletedCaseLibrary({
      list: {
        items: [{
          caseId: completedDetail.caseId,
          completedAt: completedDetail.completedAt,
          encounterId: completedDetail.encounter.id,
          encounterVersion: completedDetail.encounter.versionId,
          patient,
        }],
        ...pagination(1),
      },
      onRequest: (url, init) => {
        if (url.pathname === `/api/his/v1/doctor/cases/${activeDetail.caseId}`) {
          return Response.json(activeDetail)
        }
        if (url.pathname === `/api/his/v1/doctor/completed-cases/${completedDetail.caseId}`) {
          return Response.json(completedDetail)
        }
        if (url.pathname === `/api/his/v1/prescriptions/${prescription.id}/actions/withdraw`) {
          withdrawalRequest = JSON.parse(String(init?.body))
          const withdrawnPrescription = {
            ...prescription,
            status: 'withdrawn' as const,
            version: 3,
            withdrawal,
          }
          activeDetail = {
            ...activeDetail,
            medicationConclusion: { draftVersion: 3, prescription: withdrawnPrescription },
          }
          completedDetail = {
            ...completedDetail,
            medicationConclusion: {
              prescription: { ...withdrawnPrescription, withdrawalSupported: false },
            },
            timeline: [...completedDetail.timeline, {
              kind: 'prescription-withdrawn',
              occurredAt: withdrawal.withdrawnAt,
              reference: `PrescriptionWithdrawal/${withdrawal.id}`,
              relatedReferences: [`Prescription/${prescription.id}`],
            }],
          }
          return Response.json(commandResponse({
            medicationRequests: [{
              id: prescription.items[0]?.medicationRequestId,
              version: '3',
            }],
            prescriptionId: prescription.id,
            prescriptionVersion: 3,
            status: 'withdrawn',
            withdrawal,
          }))
        }
        return undefined
      },
    })
    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false, staleTime: Infinity },
      },
    })
    const user = userEvent.setup()
    render(
      <QueryClientProvider client={queryClient}>
        <DoctorWorkspace locale="zh-CN" session={doctorSession} />
      </QueryClientProvider>,
    )

    await user.click(await screen.findByRole('tab', { name: '完诊' }))
    await user.click(await screen.findByRole('button', { name: `查看病例 ${patient.name}` }))
    await user.click(await screen.findByRole('button', { name: '受控更正' }))
    await user.click(await screen.findByRole('menuitem', { name: '撤回处方' }))
    await waitFor(() => {
      expect(document.activeElement?.id).toBe('encounter-completion-target-medication-conclusion')
    })
    await openRoleWorkspaceTab(user, '处方')
    await user.click(await screen.findByRole('button', { name: '撤回处方' }))
    const dialog = await screen.findByRole('alertdialog', { name: '确认撤回处方' })
    expect(within(dialog).getByText(prescription.number)).toBeTruthy()
    await user.click(within(dialog).getByRole('button', { name: '确认撤回' }))

    expect(await screen.findByText('已撤回')).toBeTruthy()
    expect(withdrawalRequest).toEqual({
      expectedVersions: {
        [`MedicationRequest/${prescription.items[0]?.medicationRequestId}`]: '2',
      },
      input: { expectedPrescriptionVersion: 2 },
    })
    await user.click(screen.getByRole('tab', { name: '完诊' }))
    await user.click(await screen.findByRole('button', { name: `查看病例 ${patient.name}` }))
    expect((await screen.findAllByText(/处方已撤回/)).length).toBeGreaterThanOrEqual(1)
    expect(screen.queryByRole('button', { name: '受控更正' })).toBeNull()
    expect(screen.queryByRole('button', { name: '撤回处方' })).toBeNull()
  })

  it('keeps legacy completed facts readable without unsupported correction navigation', async () => {
    window.history.replaceState(null, '', '/consultation')
    const patient = {
      birthDate: '1988-03-16',
      gender: 'female',
      id: 'patient-completed-legacy-1',
      identifier: 'CM-SYN-LEGACY-001',
      name: '合成患者旧版病例',
      synthetic: true,
      versionId: '2',
    } as const
    const detail = {
      caseId: 'case-completed-legacy-1',
      clinicalDocuments: [{
        bundleId: 'bundle-completed-legacy-1',
        compositionId: 'composition-completed-legacy-1',
        compositionVersion: '1',
        content: {
          assessment: '甲型流感，生命体征稳定。',
          plan: '口服抗病毒药物，对症处理，必要时复诊。',
        },
        correctionSupported: false,
        documentId: 'document-completed-legacy-1',
        provenanceId: 'provenance-completed-legacy-1',
        revisionNumber: 1,
        signedAt: '2026-08-24T08:20:00+08:00',
      }],
      completedAt: '2026-08-24T09:00:00+08:00',
      encounter: {
        id: 'encounter-completed-legacy-1',
        status: 'completed',
        versionId: '6',
      },
      examinationRequests: [],
      imagingRequests: [],
      pathologyRequests: [],
      laboratoryRequests: [{
        catalogDisplay: '发热检验组合',
        correctionSupported: false,
        id: 'legacy-service-request-completed-1',
        indicationCode: 'legacy-indication',
        previousReports: [],
        report: {
          conclusion: '甲型流感抗原阳性。',
          diagnosticReportId: 'diagnostic-report-completed-legacy-1',
          diagnosticReportVersion: '1',
          issuedAt: '2026-08-24T08:40:00+08:00',
          revisionNumber: 1,
          results: [{
            code: '80382-5',
            display: '甲型流感病毒抗原',
            interpretation: 'positive',
            observationId: 'observation-completed-legacy-1',
            value: true,
          }],
          specimenId: 'specimen-completed-legacy-1',
          status: 'final',
        },
        serviceRequestId: 'service-request-completed-legacy-1',
        serviceRequestVersion: '1',
        status: 'reported',
        taskId: 'task-completed-legacy-1',
        taskVersion: '4',
        version: 1,
      }],
      medicationConclusion: {
        prescription: {
          authoredAt: '2026-08-24T08:35:00+08:00',
          authoredByPractitionerRoleId: 'practitioner-role-outpatient-doctor',
          id: 'prescription-completed-legacy-1',
          items: [{
            catalogItemId: 'medication-oseltamivir',
            courseDays: 5,
            display: '磷酸奥司他韦胶囊',
            doseText: '75 mg',
            frequencyCode: 'BID',
            medicationRequestId: 'medication-request-completed-legacy-1',
            medicationRequestVersion: '1',
            quantity: 10,
            routeCode: 'PO',
          }],
          number: 'RX-COMPLETED-LEGACY-001',
          status: 'signed',
          version: 1,
          withdrawalSupported: false,
        },
      },
      patient,
      timeline: [],
    } satisfies DoctorCompletedCaseDetail
    stubDoctorCompletedCaseLibrary({
      detail,
      list: {
        items: [{
          caseId: detail.caseId,
          completedAt: detail.completedAt,
          encounterId: detail.encounter.id,
          encounterVersion: detail.encounter.versionId,
          patient,
        }],
        ...pagination(1),
      },
      session: administratorAsDoctorSession,
    })
    const user = userEvent.setup()
    render(<WebApp />)

    await user.click(await screen.findByRole('tab', { name: '完诊' }))
    await user.click(await screen.findByRole('button', { name: `查看病例 ${patient.name}` }))

    expect(await screen.findByText('甲型流感，生命体征稳定。')).toBeTruthy()
    expect(screen.getByText('甲型流感抗原阳性。')).toBeTruthy()
    expect(screen.getByText('处方号 RX-COMPLETED-LEGACY-001')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '受控更正' })).toBeNull()
    expect(screen.queryByRole('button', { name: '更正病历' })).toBeNull()
    expect(screen.queryByRole('button', { name: '更正检验报告' })).toBeNull()
    expect(screen.queryByRole('button', { name: '撤回处方' })).toBeNull()
  })

  it('completes all five controlled clinical correction classes and shows the final timeline', async () => {
    window.history.replaceState(null, '', '/consultation')
    let clinicalRevisionRequest: unknown
    let laboratoryCancellationRequest: unknown
    let laboratoryCorrectionRequest: unknown
    let laboratoryDraftDeletionRequest: unknown
    let prescriptionDraftDeletionRequest: unknown
    let prescriptionDraftRequest: unknown
    let prescriptionIssueRequest: unknown
    let prescriptionWithdrawalRequest: unknown
    const patient = {
      birthDate: '1988-03-16',
      gender: 'female',
      id: 'patient-completed-correction-1',
      identifier: 'CM-SYN-CORRECTION-001',
      name: '合成患者病例更正',
      synthetic: true,
      versionId: '2',
    } as const
    const prescriptionDraftItem = {
      catalogItemId: 'medication-oseltamivir',
      courseDays: 5,
      doseText: '75 mg',
      frequencyCode: 'BID',
      quantity: 10,
      routeCode: 'PO',
    } as const
    const issuedPrescriptionItem = {
      ...prescriptionDraftItem,
      display: '磷酸奥司他韦胶囊',
      medicationRequestId: 'medication-request-correction-replacement-1',
      medicationRequestVersion: '1',
    }
    const issuedPrescription = {
      authoredAt: '2026-08-24T09:07:00+08:00',
      authoredByPractitionerRoleId: 'practitioner-role-outpatient-doctor',
      id: 'prescription-correction-replacement-1',
      items: [issuedPrescriptionItem],
      number: 'CM-RX-20260824-0032',
      status: 'signed' as const,
      version: 1,
    }
    const withdrawal = {
      id: 'prescription-withdrawal-correction-1',
      prescriptionId: issuedPrescription.id,
      version: 1,
      withdrawnAt: '2026-08-24T09:08:00+08:00',
      withdrawnByActorId: 'actor-administrator',
      withdrawnByPractitionerRoleId: 'practitioner-role-outpatient-doctor',
    }
    const withdrawnPrescription = {
      ...issuedPrescription,
      status: 'withdrawn' as const,
      version: 2,
      withdrawal,
    }
    const signedDocument = {
      bundleId: 'bundle-completed-correction-1',
      compositionId: 'composition-completed-correction-1',
      compositionVersion: '1',
      content: structuredClinicalDocument,
      documentId: 'document-completed-correction-1',
      provenanceId: 'provenance-completed-correction-1',
      revisionNumber: 1,
      signedAt: '2026-08-24T08:20:00+08:00',
    } as const
    const completedSignedDocument = {
      ...signedDocument,
      correctionSupported: true,
    } as const
    const report: NonNullable<LaboratoryRequest['report']> = {
      acknowledgement: {
        acknowledgedAt: '2026-08-24T08:45:00+08:00',
        acknowledgedBy: 'actor-outpatient-doctor',
        id: 'laboratory-acknowledgement-correction-1',
      },
      conclusion: 'C 反应蛋白升高，结合临床表现评估。',
      diagnosticReportId: 'diagnostic-report-correction-1',
      diagnosticReportVersion: '1',
      issuedAt: '2026-08-24T08:40:00+08:00',
      revisionNumber: 1,
      results: [{
        code: '1988-5',
        display: 'C 反应蛋白',
        interpretation: 'high',
        observationId: 'observation-correction-1',
        referenceRange: { high: 10, low: 0, text: '0-10 mg/L' },
        unit: {
          code: 'mg/L',
          display: 'mg/L',
          system: 'http://unitsofmeasure.org',
        },
        value: 28.6,
      }],
      specimenId: 'specimen-correction-1',
      status: 'final',
    }
    const laboratoryRequest: LaboratoryRequest = {
      catalogItemId: 'lab-crp',
      id: 'laboratory-request-correction-1',
      indicationCode: 'fever',
      previousReports: [],
      report,
      serviceRequestId: 'service-request-correction-1',
      serviceRequestVersion: '2',
      status: 'acknowledged',
      taskId: 'task-laboratory-correction-1',
      taskVersion: '5',
      version: 5,
    }
    const issuedLaboratoryRequest: LaboratoryRequest = {
      catalogItemId: 'lab-cbc',
      id: 'laboratory-request-cancellation-1',
      indicationCode: 'fever',
      previousReports: [],
      serviceRequestId: 'service-request-cancellation-1',
      serviceRequestVersion: '1',
      status: 'issued',
      taskId: 'task-laboratory-cancellation-1',
      taskVersion: '1',
      version: 1,
    }
    const completedLaboratoryRequest = {
      ...laboratoryRequest,
      correctionSupported: true,
    } as const
    const completedIssuedLaboratoryRequest = {
      ...issuedLaboratoryRequest,
      correctionSupported: false,
    } as const
    const completedDetail = {
      caseId: 'case-completed-correction-1',
      clinicalDocuments: [completedSignedDocument],
      completedAt: '2026-08-24T09:00:00+08:00',
      encounter: {
        id: 'encounter-completed-correction-1',
        status: 'completed',
        versionId: '6',
      },
      examinationRequests: [],
      imagingRequests: [],
      pathologyRequests: [],
      laboratoryRequests: [completedIssuedLaboratoryRequest, completedLaboratoryRequest],
      patient,
      timeline: [{
        kind: 'clinical-document-signed',
        occurredAt: signedDocument.signedAt,
        reference: `Composition/${signedDocument.compositionId}`,
        relatedReferences: [`Bundle/${signedDocument.bundleId}`],
      }, {
        kind: 'laboratory-request-issued',
        occurredAt: '2026-08-24T08:30:00+08:00',
        reference: `ServiceRequest/${issuedLaboratoryRequest.serviceRequestId}`,
        relatedReferences: [`Task/${issuedLaboratoryRequest.taskId}`],
      }, {
        kind: 'laboratory-report-issued',
        occurredAt: report.issuedAt,
        reference: `DiagnosticReport/${report.diagnosticReportId}`,
        relatedReferences: report.results.map(result => `Observation/${result.observationId}`),
      }],
    } satisfies DoctorCompletedCaseDetail
    const revisedDocument: DoctorCompletedCaseDetail['clinicalDocuments'][number] = {
      ...completedSignedDocument,
      bundleId: 'bundle-completed-correction-2',
      compositionId: 'composition-completed-correction-2',
      documentId: 'document-completed-correction-2',
      provenanceId: 'provenance-completed-correction-2',
      revisionNumber: 2,
      revisionOfCompositionId: signedDocument.compositionId,
      revisionReason: '补充检验复核后的处置说明。',
      signedAt: '2026-08-24T09:10:00+08:00',
    }
    const revisedReport: NonNullable<LaboratoryRequest['report']> = {
      conclusion: '复核后 C 反应蛋白仍升高。',
      diagnosticReportId: 'diagnostic-report-correction-2',
      diagnosticReportVersion: '1',
      issuedAt: '2026-08-24T09:20:00+08:00',
      revisionNumber: 2,
      revisionOfDiagnosticReportId: report.diagnosticReportId,
      revisionReason: '复核仪器原始数据后更正。',
      results: report.results.map(result => typeof result.value === 'number' && 'unit' in result
        ? {
            ...result,
            observationId: 'observation-correction-2',
            value: 29.1,
          }
        : result),
      specimenId: report.specimenId,
      status: 'final',
    }
    let currentCompletedDetail: DoctorCompletedCaseDetail = completedDetail
    const clinicalRevisionEvent: DoctorCompletedCaseDetail['timeline'][number] = {
      kind: 'clinical-document-revised',
      occurredAt: revisedDocument.signedAt,
      reference: `Composition/${revisedDocument.compositionId}`,
      relatedReferences: [`Composition/${signedDocument.compositionId}`],
    }
    const laboratoryCorrectionEvent: DoctorCompletedCaseDetail['timeline'][number] = {
      kind: 'laboratory-report-revised',
      occurredAt: revisedReport.issuedAt,
      reference: `DiagnosticReport/${revisedReport.diagnosticReportId}`,
      relatedReferences: [`DiagnosticReport/${report.diagnosticReportId}`],
    }
    const laboratoryCancellationEvent: DoctorCompletedCaseDetail['timeline'][number] = {
      kind: 'laboratory-request-cancelled',
      occurredAt: '2026-08-24T09:05:00+08:00',
      reference: `LaboratoryRequest/${issuedLaboratoryRequest.id}`,
      relatedReferences: [
        `ServiceRequest/${issuedLaboratoryRequest.serviceRequestId}`,
        `Task/${issuedLaboratoryRequest.taskId}`,
      ],
    }
    const laboratoryDraftDeletionEvent: DoctorCompletedCaseDetail['timeline'][number] = {
      kind: 'laboratory-request-draft-deleted',
      occurredAt: '2026-08-24T09:01:00+08:00',
      reference: 'ActionTrace/trace-laboratory-draft-deletion-1',
      relatedReferences: [`LaboratoryRequestDraft/${completedDetail.caseId}`],
    }
    const prescriptionIssuedEvent: DoctorCompletedCaseDetail['timeline'][number] = {
      kind: 'prescription-issued',
      occurredAt: issuedPrescription.authoredAt,
      reference: `Prescription/${issuedPrescription.id}`,
      relatedReferences: issuedPrescription.items.map(
        item => `MedicationRequest/${item.medicationRequestId}`,
      ),
    }
    const prescriptionDraftDeletionEvent: DoctorCompletedCaseDetail['timeline'][number] = {
      kind: 'prescription-draft-deleted',
      occurredAt: '2026-08-24T09:06:00+08:00',
      reference: 'ActionTrace/trace-prescription-draft-deletion-1',
      relatedReferences: [`PrescriptionDraft/${completedDetail.caseId}`],
    }
    const prescriptionWithdrawalEvent: DoctorCompletedCaseDetail['timeline'][number] = {
      kind: 'prescription-withdrawn',
      occurredAt: withdrawal.withdrawnAt,
      reference: `PrescriptionWithdrawal/${withdrawal.id}`,
      relatedReferences: [`Prescription/${issuedPrescription.id}`],
    }
    let currentActiveDetail: DoctorCaseDetail = {
      registrationNumber: null,
      allergies: [],
      caseId: completedDetail.caseId,
      clinicalDocument: { signed: [signedDocument] },
      consultation: { turns: [], version: 1 },
      diagnosis: prerequisiteSatisfiedOutpatientSlice.diagnosis,
      encounter: {
        id: completedDetail.encounter.id,
        status: 'in-progress',
        versionId: completedDetail.encounter.versionId,
      },
      laboratoryRequests: {
        draft: { catalogItemId: 'lab-crp', indicationCode: 'fever' },
        draftVersion: 1,
        reportingSupported: true,
        requests: [issuedLaboratoryRequest, laboratoryRequest],
      },
      medicationConclusion: {
        draft: { items: [prescriptionDraftItem] },
        draftVersion: 1,
      },
      patient,
      presentation: doctorPresentation,
      priorFacts: [],
      status: 'revisit-draft',
      taskId: 'task-doctor-completed-correction-1',
      taskVersion: '2',
    }
    const laboratoryCorrectionSequence: Array<{ path: string; practitionerRoleId: string | null }> = []
    const changesets = createMockChangesetRouter({
      patientIdBySubject: { [completedDetail.caseId]: patient.id },
      initialBySubject: {
        [completedDetail.caseId]: [
          createMockChangesetGroup({
            groupKind: 'investigation-batch',
            investigationKind: 'laboratory',
            payload: { items: [{ rowId: 'lab-corr-1', catalogItemId: 'lab-crp', indicationCode: 'fever' }] },
            createdSeq: 1,
          }),
          createMockChangesetGroup({
            groupKind: 'prescription-sheet',
            payload: { items: [{ rowId: 'rx-corr-1', ...prescriptionDraftItem }] },
            createdSeq: 2,
          }),
        ],
      },
      onEdit: (input) => {
        if (input.edits.some(edit => edit.groupKind === 'investigation-batch' && edit.action === 'discard-group')) {
          laboratoryDraftDeletionRequest = input
          currentCompletedDetail = {
            ...currentCompletedDetail,
            timeline: [...currentCompletedDetail.timeline, laboratoryDraftDeletionEvent],
          }
        }
        if (input.edits.some(edit => edit.groupKind === 'prescription-sheet' && edit.action === 'discard-group')) {
          prescriptionDraftDeletionRequest = input
          currentCompletedDetail = {
            ...currentCompletedDetail,
            timeline: [...currentCompletedDetail.timeline, prescriptionDraftDeletionEvent],
          }
        }
        if (input.edits.some(edit => edit.groupKind === 'prescription-sheet' && edit.action === 'patch')) {
          prescriptionDraftRequest = input
        }
        return undefined
      },
      onSign: (input, selectedGroups) => {
        if (selectedGroups.some(g => g.groupKind === 'prescription-sheet')) {
          prescriptionIssueRequest = input
          currentActiveDetail = {
            ...currentActiveDetail,
            medicationConclusion: {
              draftVersion: 4,
              prescription: issuedPrescription,
            },
          }
          currentCompletedDetail = {
            ...currentCompletedDetail,
            medicationConclusion: {
              prescription: { ...issuedPrescription, withdrawalSupported: true },
            },
            timeline: [...currentCompletedDetail.timeline, prescriptionIssuedEvent],
          }
        }
        return undefined
      },
    })
    stubDoctorCompletedCaseLibrary({
      list: {
        items: [{
          caseId: completedDetail.caseId,
          completedAt: completedDetail.completedAt,
          encounterId: completedDetail.encounter.id,
          encounterVersion: completedDetail.encounter.versionId,
          patient,
        }],
        ...pagination(1),
      },
      onRequest: async (url, init) => {
        const csRes = await changesets.handle(url, init)
        if (csRes !== undefined) return csRes
        if (url.pathname === '/api/auth/role') {
          throw new Error('Laboratory report correction must not mutate shared session role')
        }
        if (url.pathname.startsWith('/api/his/v1/doctor/')) {
          const requestRoleId = new Headers(init?.headers).get('X-ClinMesh-Practitioner-Role')
          if (requestRoleId !== null && requestRoleId !== 'practitioner-role-outpatient-doctor') {
            return Response.json({ error: { code: 'ROLE_NOT_ALLOWED', message: 'Doctor role required' } }, { status: 403 })
          }
        }
        if (url.pathname === '/api/his/v1/catalogs/clinical') {
          return Response.json({
            diagnoses: [{
              code: 'J10.1',
              id: 'diagnosis-influenza-a',
              nameEn: 'Influenza with other respiratory manifestations',
              nameZh: '流感伴其他呼吸道表现',
              system: 'http://hl7.org/fhir/sid/icd-10',
              version: 1,
            }],
            laboratory: [{
              allowedIndicationCodes: ['fever'],
              contraindicatedAllergyCodes: [],
              id: 'lab-cbc',
              nameEn: 'Complete blood count',
              nameZh: '血常规',
              priceFen: 2_500,
              version: 1,
            }, {
              allowedIndicationCodes: ['fever'],
              contraindicatedAllergyCodes: [],
              id: 'lab-crp',
              nameEn: 'C-reactive protein',
              nameZh: 'C 反应蛋白',
              priceFen: 4_300,
              version: 1,
            }],
            medications: [{
              allowedCombinationIds: ['medication-oseltamivir'],
              allowedCourseDays: [5],
              allowedDoseTexts: ['75 mg'],
              allowedFrequencyCodes: ['BID'],
              allowedQuantities: [10],
              allowedRouteCodes: ['PO'],
              defaultCourseDays: 5,
              defaultDoseText: '75 mg',
              defaultFrequencyCode: 'BID',
              defaultQuantity: 10,
              defaultRouteCode: 'PO',
              id: 'medication-oseltamivir',
              nameEn: 'Oseltamivir phosphate capsules',
              nameZh: '磷酸奥司他韦胶囊',
              priceFen: 1_680,
              version: 1,
            }],
            prescriptionConclusionSupported: true,
          })
        }
        if (url.pathname === '/api/his/v1/doctor/queue') {
          return Response.json({
            items: [{
              registrationNumber: null,
              caseId: completedDetail.caseId,
              encounterId: completedDetail.encounter.id,
              encounterVersion: completedDetail.encounter.versionId,
              patient,
              presentation: doctorPresentation,
              status: 'revisit-draft',
              taskId: currentActiveDetail.taskId,
              taskVersion: currentActiveDetail.taskVersion,
            }],
            ...pagination(1),
          })
        }
        if (
          url.pathname
          === `/api/his/v1/doctor/cases/${completedDetail.caseId}`
        ) {
          return Response.json(currentActiveDetail)
        }
        if (
          url.pathname
          === `/api/his/v1/doctor/completed-cases/${completedDetail.caseId}`
        ) {
          return Response.json(currentCompletedDetail)
        }
        if (
          url.pathname
          === `/api/his/v1/encounters/${completedDetail.encounter.id}/laboratory-request/draft`
        ) {
          laboratoryDraftDeletionRequest = JSON.parse(String(init?.body))
          const requestState = currentActiveDetail.laboratoryRequests
          if (requestState === undefined) throw new Error('Laboratory state was not found')
          currentActiveDetail = {
            ...currentActiveDetail,
            laboratoryRequests: {
              draftVersion: 2,
              reportingSupported: requestState.reportingSupported,
              requests: requestState.requests,
            },
          }
          currentCompletedDetail = {
            ...currentCompletedDetail,
            timeline: [...currentCompletedDetail.timeline, laboratoryDraftDeletionEvent],
          }
          return Response.json(commandResponse({
            caseId: completedDetail.caseId,
            draftVersion: 2,
          }))
        }
        if (
          url.pathname
          === `/api/his/v1/laboratory-requests/${issuedLaboratoryRequest.id}/actions/cancel`
        ) {
          laboratoryCancellationRequest = JSON.parse(String(init?.body))
          const cancelledRequest: LaboratoryRequest = {
            ...issuedLaboratoryRequest,
            serviceRequestVersion: '2',
            status: 'cancelled',
            taskVersion: '2',
            version: 2,
          }
          const requestState = currentActiveDetail.laboratoryRequests
          if (requestState === undefined) throw new Error('Laboratory state was not found')
          currentActiveDetail = {
            ...currentActiveDetail,
            laboratoryRequests: {
              ...requestState,
              requests: requestState.requests.map(request => (
                request.id === cancelledRequest.id ? cancelledRequest : request
              )),
            },
          }
          currentCompletedDetail = {
            ...currentCompletedDetail,
            laboratoryRequests: currentCompletedDetail.laboratoryRequests.map(request => (
              request.id === cancelledRequest.id
                ? { ...cancelledRequest, correctionSupported: false }
                : request
            )),
            timeline: [...currentCompletedDetail.timeline, laboratoryCancellationEvent],
          }
          return Response.json({ ...commandResponse({ request: cancelledRequest }), effects: [
            { kind: 'updated', reference: 'Task/task-laboratory-cancellation-1', versionId: '2' },
            { kind: 'updated', reference: 'ServiceRequest/service-request-cancellation-1', versionId: '2' },
          ] })
        }
        if (
          url.pathname
          === `/api/his/v1/encounters/${completedDetail.encounter.id}/prescription/draft`
        ) {
          if (init?.method === 'DELETE') {
            prescriptionDraftDeletionRequest = JSON.parse(String(init.body))
            currentActiveDetail = {
              ...currentActiveDetail,
              medicationConclusion: { draftVersion: 2 },
            }
            currentCompletedDetail = {
              ...currentCompletedDetail,
              timeline: [...currentCompletedDetail.timeline, prescriptionDraftDeletionEvent],
            }
            return Response.json(commandResponse({ draftVersion: 2 }))
          }
          prescriptionDraftRequest = JSON.parse(String(init?.body))
          currentActiveDetail = {
            ...currentActiveDetail,
            medicationConclusion: {
              draft: { items: [prescriptionDraftItem] },
              draftVersion: 3,
            },
          }
          return Response.json(commandResponse({ draftVersion: 3 }))
        }
        if (
          url.pathname
          === `/api/his/v1/doctor/cases/${completedDetail.caseId}/recommendations/prescription/actions/confirm`
        ) {
          prescriptionIssueRequest = JSON.parse(String(init?.body))
          currentActiveDetail = {
            ...currentActiveDetail,
            medicationConclusion: {
              draftVersion: 4,
              prescription: issuedPrescription,
            },
          }
          currentCompletedDetail = {
            ...currentCompletedDetail,
            medicationConclusion: {
              prescription: { ...issuedPrescription, withdrawalSupported: true },
            },
            timeline: [...currentCompletedDetail.timeline, prescriptionIssuedEvent],
          }
          return Response.json(commandResponse({
            kind: 'prescription', draftVersion: 4, encounterVersion: '6', recordIds: [issuedPrescription.id],
          }))
        }
        if (
          url.pathname
          === `/api/his/v1/prescriptions/${issuedPrescription.id}/actions/withdraw`
        ) {
          prescriptionWithdrawalRequest = JSON.parse(String(init?.body))
          currentActiveDetail = {
            ...currentActiveDetail,
            medicationConclusion: {
              draftVersion: 4,
              prescription: withdrawnPrescription,
            },
          }
          currentCompletedDetail = {
            ...currentCompletedDetail,
            medicationConclusion: {
              prescription: { ...withdrawnPrescription, withdrawalSupported: false },
            },
            timeline: [...currentCompletedDetail.timeline, prescriptionWithdrawalEvent],
          }
          return Response.json(commandResponse({
            medicationRequests: [{
              id: issuedPrescriptionItem.medicationRequestId,
              version: '2',
            }],
            prescriptionId: issuedPrescription.id,
            prescriptionVersion: 2,
            status: 'withdrawn',
            withdrawal,
          }))
        }
        if (
          url.pathname
          === '/api/his/v1/clinical-documents/composition-completed-correction-1/actions/revise'
        ) {
          clinicalRevisionRequest = JSON.parse(String(init?.body))
          currentCompletedDetail = {
            ...currentCompletedDetail,
            clinicalDocuments: [completedSignedDocument, revisedDocument],
            timeline: [...currentCompletedDetail.timeline, clinicalRevisionEvent],
          }
          return Response.json(commandResponse({
            bundleId: 'bundle-completed-correction-2',
            compositionId: 'composition-completed-correction-2',
            compositionVersion: '1',
            documentId: 'document-completed-correction-2',
            provenanceId: 'provenance-completed-correction-2',
            revisionNumber: 2,
            revisionOfCompositionId: signedDocument.compositionId,
          }))
        }
        if (
          url.pathname
          === '/api/his/v1/laboratory-requests/laboratory-request-correction-1/reports/diagnostic-report-correction-1/actions/correct'
        ) {
          const requestRoleId = new Headers(init?.headers).get('X-ClinMesh-Practitioner-Role')
          if (requestRoleId !== 'practitioner-role-administrator') {
            return Response.json({ error: { code: 'ROLE_NOT_ALLOWED', message: 'An administrator role is required' } }, { status: 403 })
          }
          laboratoryCorrectionSequence.push({ path: url.pathname, practitionerRoleId: requestRoleId })
          laboratoryCorrectionRequest = JSON.parse(String(init?.body))
          const revisedLaboratoryRequest: LaboratoryRequest = {
            ...laboratoryRequest,
            previousReports: [report],
            report: revisedReport,
            status: 'reported',
            version: laboratoryRequest.version + 1,
          }
          const requestState = currentActiveDetail.laboratoryRequests
          if (requestState === undefined) throw new Error('Laboratory state was not found')
          currentActiveDetail = {
            ...currentActiveDetail,
            laboratoryRequests: {
              ...requestState,
              requests: requestState.requests.map(request => (
                request.id === revisedLaboratoryRequest.id ? revisedLaboratoryRequest : request
              )),
            },
          }
          currentCompletedDetail = {
            ...currentCompletedDetail,
            laboratoryRequests: currentCompletedDetail.laboratoryRequests.map(request => (
              request.id === revisedLaboratoryRequest.id
                ? { ...revisedLaboratoryRequest, correctionSupported: true }
                : request
            )),
            timeline: [...currentCompletedDetail.timeline, laboratoryCorrectionEvent],
          }
          return Response.json(commandResponse({
            diagnosticReportId: 'diagnostic-report-correction-2',
            previousDiagnosticReportId: report.diagnosticReportId,
            provenanceId: 'provenance-report-correction-2',
            requestId: laboratoryRequest.id,
            requestVersion: laboratoryRequest.version + 1,
            status: 'reported',
          }))
        }
        return undefined
      },
      session: administratorAsDoctorSession,
    })
    const user = userEvent.setup()
    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false, staleTime: Infinity },
      },
    })
    render(
      <QueryClientProvider client={queryClient}>
        <DoctorWorkspace locale="zh-CN" session={administratorAsDoctorSession} />
      </QueryClientProvider>,
    )

    await openRoleWorkspaceTab(user, '检验')
    const labPending = await screen.findByRole('region', { name: '待签批检验项目' })
    await user.click(within(labPending).getByRole('button', { name: '清空待签批' }))
    await waitFor(() => expect(laboratoryDraftDeletionRequest).toBeDefined())

    expect(await screen.findByText('暂无待签批检验项目')).toBeTruthy()
    await user.click(await screen.findByRole('button', { name: '取消申请：lab-cbc' }))
    const laboratoryCancellationDialog = await screen.findByRole('dialog', { name: '取消申请核对' })
    expect(within(laboratoryCancellationDialog).getByText('lab-cbc')).toBeTruthy()
    await user.click(within(laboratoryCancellationDialog).getByRole('button', { name: '确认取消申请' }))
    await waitFor(() => expect(screen.getByRole('region', { name: '取消申请结果' }).textContent).toContain('lab-cbc：办理成功'))
    expect(laboratoryCancellationRequest).toEqual({
      expectedVersions: {
        'ServiceRequest/service-request-cancellation-1': '1',
        'Task/task-laboratory-cancellation-1': '1',
      },
      input: { expectedRequestVersion: 1, reasonCode: 'no-longer-needed' },
    })

    await openRoleWorkspaceTab(user, '处方')
    await user.click(await screen.findByRole('button', { name: '删除草稿' }))
    const prescriptionDraftDialog = await screen.findByRole('alertdialog', { name: '确认删除处方草稿' })
    expect(within(prescriptionDraftDialog).getByText('磷酸奥司他韦胶囊')).toBeTruthy()
    await user.click(within(prescriptionDraftDialog).getByRole('button', { name: '确认删除' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog', { name: '确认删除处方草稿' })).toBeNull())
    await waitFor(() => expect(prescriptionDraftDeletionRequest).toBeDefined())

    // 弹窗合同：清空待签批处方后从「添加药品」弹窗重选替代药品并走底部签批栏统一签批。
    await user.click(screen.getByRole('button', { name: '添加药品' }))
    const replacementComposer = within(await screen.findByRole('dialog'))
    await user.click(await replacementComposer.findByRole('button', { name: '选择 磷酸奥司他韦胶囊' }))
    await user.click(replacementComposer.getByRole('button', { name: '加入处方' }))
    expect(screen.getByRole('dialog')).toBeTruthy()
    await user.click(replacementComposer.getByRole('button', { name: '完成选择' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(prescriptionDraftRequest).toBeDefined(), { timeout: 3_000 })
    await user.click(await screen.findByRole('button', { name: /^核对(?:门诊病历|处方|无需用药|\d+ 项)/ }))
    await user.click(await screen.findByRole('button', { name: /^签(?:发|署)/ }))
    expect(await screen.findByText('已开具')).toBeTruthy()
    expect(prescriptionIssueRequest).toBeDefined()

    await user.click(screen.getByRole('button', { name: '撤回处方' }))
    const prescriptionWithdrawalDialog = await screen.findByRole('alertdialog', {
      name: '确认撤回处方',
    })
    expect(within(prescriptionWithdrawalDialog).getByText(issuedPrescription.number)).toBeTruthy()
    await user.click(within(prescriptionWithdrawalDialog).getByRole('button', { name: '确认撤回' }))
    expect(await screen.findByText('已撤回')).toBeTruthy()
    expect(prescriptionWithdrawalRequest).toEqual({
      expectedVersions: {
        'MedicationRequest/medication-request-correction-replacement-1': '1',
      },
      input: { expectedPrescriptionVersion: 1 },
    })

    await user.click(await screen.findByRole('tab', { name: '完诊' }))
    await user.click(await screen.findByRole('button', { name: `查看病例 ${patient.name}` }))
    expect(await screen.findByText('只读详情')).toBeTruthy()
    expect(screen.getByText('偏高').getAttribute('data-variant')).toBe('warning')
    expect(screen.queryByRole('button', { name: '提交病历修订' })).toBeNull()

    await user.click(screen.getByRole('button', { name: '受控更正' }))
    await user.click(await screen.findByRole('menuitem', { name: '更正病历' }))
    await waitFor(() => {
      expect(document.activeElement?.id).toBe('encounter-completion-target-clinical-document')
    })
    expect(screen.getByRole('tab', { name: '在诊' }).getAttribute('aria-selected')).toBe('true')
    const revisionForm = await screen.findByRole('form', { name: '修订病历版本' })
    await user.type(within(revisionForm).getByLabelText('修订原因'), '补充检验复核后的处置说明。')
    await user.click(within(revisionForm).getByRole('button', { name: '提交病历修订' }))
    const revisionConfirmation = await screen.findByRole('alertdialog', {
      name: '确认提交病历修订',
    })
    await user.click(within(revisionConfirmation).getByRole('button', { name: '确认提交修订' }))
    await waitFor(() => {
      expect(clinicalRevisionRequest).toMatchObject({
        expectedVersions: {
          'Composition/composition-completed-correction-1': '1',
          'Encounter/encounter-completed-correction-1': '6',
        },
        input: { reason: '补充检验复核后的处置说明。' },
      })
    })

    await user.click(screen.getByRole('tab', { name: '完诊' }))
    await user.click(await screen.findByRole('button', { name: `查看病例 ${patient.name}` }))
    await user.click(await screen.findByRole('tab', { name: /正式病历/ }))
    expect(await screen.findByText(/第 2 次签署/)).toBeTruthy()
    expect(screen.getByText('补充检验复核后的处置说明。')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '受控更正' }))
    await user.click(await screen.findByRole('menuitem', { name: '更正检验报告' }))
    await waitFor(() => {
      expect(document.activeElement?.id).toBe('encounter-completion-target-laboratory')
    })
    expect(screen.getByRole('tab', { name: '在诊' }).getAttribute('aria-selected')).toBe('true')
    const correctionForm = await screen.findByRole('form', { name: '更正检验报告 C 反应蛋白' })
    await user.clear(within(correctionForm).getByLabelText('更正后结论'))
    await user.type(within(correctionForm).getByLabelText('更正后结论'), '复核后 C 反应蛋白仍升高。')
    await user.clear(within(correctionForm).getByLabelText('C 反应蛋白 · 结果'))
    await user.type(within(correctionForm).getByLabelText('C 反应蛋白 · 结果'), '29.1')
    await user.type(within(correctionForm).getByLabelText('更正原因'), '复核仪器原始数据后更正。')
    await user.click(within(correctionForm).getByRole('button', { name: '预览报告更正' }))
    const confirmation = await screen.findByRole('alertdialog', { name: '确认更正检验报告' })
    expect(within(confirmation).getByText('复核后 C 反应蛋白仍升高。')).toBeTruthy()
    expect(within(confirmation).getByText('29.1 mg/L')).toBeTruthy()
    expect(within(confirmation).getByText('复核仪器原始数据后更正。')).toBeTruthy()
    await user.click(within(confirmation).getByRole('button', { name: '确认更正检验报告' }))
    await waitFor(() => {
      expect(laboratoryCorrectionRequest).toEqual({
        expectedVersions: { 'DiagnosticReport/diagnostic-report-correction-1': '1' },
        input: {
          conclusion: '复核后 C 反应蛋白仍升高。',
          expectedRequestVersion: 5,
          reason: '复核仪器原始数据后更正。',
          results: [{ code: '1988-5', value: 29.1 }],
        },
      })
      expect(laboratoryCorrectionSequence).toEqual([
        {
          path: '/api/his/v1/laboratory-requests/laboratory-request-correction-1/reports/diagnostic-report-correction-1/actions/correct',
          practitionerRoleId: 'practitioner-role-administrator',
        },
      ])
    })

    await user.click(screen.getByRole('tab', { name: '完诊' }))
    await user.click(await screen.findByRole('button', { name: `查看病例 ${patient.name}` }))
    await user.click(await screen.findByRole('tab', { name: /检验检查与闭环/ }))
    expect(await screen.findByText('当前报告')).toBeTruthy()
    expect(screen.getByText('复核后 C 反应蛋白仍升高。')).toBeTruthy()
    await user.click(await screen.findByRole('tab', { name: /数据血缘与审计/ }))
    await user.click(await screen.findByRole('radio', { name: '全链路审计轴 & 原始问诊' }))
    const timeline = await screen.findByRole('region', { name: '诊疗时间线' })
    expect(within(timeline).getByText('签署病历')).toBeTruthy()
    expect(within(timeline).getByText('修订病历')).toBeTruthy()
    expect(within(timeline).getByText('删除检验草稿')).toBeTruthy()
    expect(within(timeline).getByText('开具检验申请')).toBeTruthy()
    expect(within(timeline).getByText('取消检验申请')).toBeTruthy()
    expect(within(timeline).getByText('签发检验报告')).toBeTruthy()
    expect(within(timeline).getByText('更正检验报告')).toBeTruthy()
    expect(within(timeline).getByText('删除处方草稿')).toBeTruthy()
    expect(within(timeline).getByText('开具处方')).toBeTruthy()
    expect(within(timeline).getByText('撤回处方')).toBeTruthy()
  }, 30_000)

  it('partially dispenses from a versioned lot before completing the Scenario Run', async () => {
    let dispensedQuantity = 0
    let dispenseCount = 0
    let reviewed = false
    const patient = {
      birthDate: '1990-05-10',
      gender: 'male',
      id: 'patient-1',
      identifier: 'CM-SYN-001',
      name: '合成患者周明',
      synthetic: true,
      versionId: '1',
    }
    const pendingPrescription = {
      allergyWarnings: [],
      authoredBy: 'actor-outpatient-doctor',
      caseId: 'case-1',
      encounterId: 'encounter-1',
      encounterStatus: 'completed',
      encounterVersion: '7',
      medications: [{
        doseText: '75 mg',
        frequencyCode: 'BID',
        routeCode: 'PO',
        lots: [{
          expiresOn: '2027-12-31',
          id: 'lot-oseltamivir-001',
          locationId: 'location-pharmacist',
          lotNumber: 'SYN-OS-001',
          quantityOnHand: 1000,
          version: 1,
        }],
        medicationId: 'medication-oseltamivir',
        medicationRequestId: 'medication-request-1',
        medicationRequestVersion: '2',
        nameEn: 'Oseltamivir capsules',
        nameZh: '磷酸奥司他韦胶囊',
        dispensedQuantity: 0,
        quantity: 10,
        remainingQuantity: 10,
        unitPriceFen: 760,
      }],
      patient,
      prescriptionId: 'prescription-1',
      prescriptionNumber: 'CM-RX-20260824-0001',
      prescriptionStatus: 'paid',
      prescriptionVersion: 3,
      status: 'awaiting-review',
    }
    // 第一张处方发完后，待发队列只剩下一位患者。
    const nextPrescription = { ...pendingPrescription, caseId: 'case-2', encounterId: 'encounter-2',
      patient: { ...patient, id: 'patient-2', identifier: 'CM-SYN-002', name: '合成患者李建国' },
      prescriptionId: 'prescription-2', prescriptionNumber: 'CM-RX-20260824-0002' }
    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/auth/context') return Response.json(pharmacistSession)
      if (url.pathname === '/api/his/v1/pharmacy/queue') {
        const status = url.searchParams.get('status') ?? 'pending'
        const completed = dispensedQuantity === 10
        const hasItem = status === (completed ? 'completed' : 'pending')
        if (completed && status === 'pending') return Response.json({ items: [nextPrescription], ...pagination(1) })
        return Response.json({
          items: hasItem ? [{
            ...pendingPrescription,
            medications: pendingPrescription.medications.map(medication => ({
              ...medication,
              dispensedQuantity,
              lots: medication.lots.map(lot => ({
                ...lot,
                quantityOnHand: 1000 - dispensedQuantity,
                version: 1 + dispenseCount,
              })),
              remainingQuantity: 10 - dispensedQuantity,
            })),
            prescriptionStatus: completed ? 'dispensed' : 'paid',
            prescriptionVersion: 3 + Number(reviewed) + dispenseCount,
            ...(reviewed ? {
              review: {
                note: '已核对诊断、剂量与用药禁忌。',
                reviewId: 'prescription-review-1',
                reviewedAt: '2026-08-24T10:00:00+08:00',
                reviewedBy: 'actor-pharmacist',
              },
            } : {}),
            status: completed
              ? 'completed'
              : dispensedQuantity > 0
                ? 'partially-dispensed'
                : reviewed ? 'awaiting-dispense' : 'awaiting-review',
          }] : [],
          ...pagination(hasItem ? 1 : 0),
        })
      }
      if (url.pathname === '/api/his/v1/prescriptions/prescription-1/actions/review') {
        const body = JSON.parse(String(init?.body)) as {
          expectedVersions: Record<string, string>
          input: Record<string, unknown>
        }
        expect(body).toEqual({
          expectedVersions: {
            'Encounter/encounter-1': '7',
            'MedicationRequest/medication-request-1': '2',
          },
          input: {
            expectedPrescriptionVersion: 3,
            note: '已核对诊断、剂量与用药禁忌。',
          },
        })
        reviewed = true
        return Response.json(commandResponse({
          prescriptionId: 'prescription-1',
          prescriptionVersion: 4,
          reviewId: 'prescription-review-1',
          status: 'awaiting-dispense',
        }))
      }
      if (url.pathname === '/api/his/v1/prescriptions/prescription-1/actions/dispense') {
        const body = JSON.parse(String(init?.body)) as {
          expectedVersions: Record<string, string>
          input: {
            expectedPrescriptionVersion: number
            lotSelections: Array<{ expectedVersion: number; lotId: string; quantity: number }>
          }
        }
        expect(body).toEqual({
          expectedVersions: {
            'Encounter/encounter-1': '7',
            'MedicationRequest/medication-request-1': '2',
          },
          input: {
            expectedPrescriptionVersion: 4 + dispenseCount,
            lotSelections: [{
              expectedVersion: 1 + dispenseCount,
              lotId: 'lot-oseltamivir-001',
              quantity: body.input.lotSelections[0]?.quantity,
            }],
          },
        })
        dispensedQuantity += body.input.lotSelections[0]?.quantity ?? 0
        dispenseCount += 1
        const completed = dispensedQuantity === 10
        return Response.json(commandResponse({
          medicationDispenseIds: [`medication-dispense-${dispenseCount}`],
          prescriptionId: 'prescription-1',
          prescriptionVersion: 4 + dispenseCount,
          scenarioStatus: completed ? 'completed' : 'active',
          status: completed ? 'completed' : 'partial',
        }))
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)
    await waitForRoleWorkspace()

    expect((await screen.findAllByText('CM-RX-20260824-0001')).length).toBeGreaterThan(0)
    expect(screen.getByText('磷酸奥司他韦胶囊')).toBeTruthy()
    expect(screen.getByText('就诊已完成')).toBeTruthy()
    expect(screen.getByText('待审核')).toBeTruthy()
    expect(screen.queryByRole('combobox', { name: '库存批次 · 磷酸奥司他韦胶囊' })).toBeNull()
    expect(screen.queryByRole('spinbutton', { name: '本次发放数量 · 磷酸奥司他韦胶囊' })).toBeNull()
    expect(screen.queryByRole('button', { name: '确认发药' })).toBeNull()
    await user.type(screen.getByLabelText('审核意见'), '已核对诊断、剂量与用药禁忌。')
    await user.click(screen.getByRole('button', { name: '审核处方' }))
    await user.click(screen.getByRole('button', { name: '审核通过' }))

    expect(await screen.findByText('处方审核通过')).toBeTruthy()
    expect((await screen.findByRole('combobox', { name: '库存批次 · 磷酸奥司他韦胶囊' })).textContent).toContain('SYN-OS-001')
    expect(await screen.findByText('待发')).toBeTruthy()
    expect(screen.getByText('已核对诊断、剂量与用药禁忌。')).toBeTruthy()
    const firstQuantity = screen.getByRole('spinbutton', {
      name: '本次发放数量 · 磷酸奥司他韦胶囊',
    })
    await user.clear(firstQuantity)
    await user.type(firstQuantity, '4')
    await user.click(screen.getByRole('button', { name: '审阅发药' }))
    await user.click(screen.getByRole('button', { name: '确认发药' }))

    expect(await screen.findByText(`${patient.name} · 部分发药完成`)).toBeTruthy()
    expect(screen.getByText('业务流程仍在进行')).toBeTruthy()
    expect(await screen.findByText('部分已发')).toBeTruthy()
    const remainder = await screen.findByRole('spinbutton', {
      name: '本次发放数量 · 磷酸奥司他韦胶囊',
    }) as HTMLInputElement
    expect(remainder.value).toBe('6')
    await user.click(screen.getByRole('button', { name: '审阅发药' }))
    await user.click(screen.getByRole('button', { name: '确认发药' }))

    expect(await screen.findByText('业务流程已完成')).toBeTruthy()
    expect(document.body.textContent).not.toMatch(forbiddenChineseClinicalUiTerms)
    await user.click(await screen.findByRole('button', { name: '下一位：合成患者李建国' }))
    expect(await within(screen.getByRole('region', { name: '当前操作' })).findByText('CM-RX-20260824-0002')).toBeTruthy()
    await user.click(screen.getByRole('tab', { name: '已发药' }))
    expect((await screen.findAllByText('CM-RX-20260824-0001')).length).toBeGreaterThan(0)
    expect(screen.queryByText('库存 990')).toBeNull()
    expect(screen.queryByRole('combobox', { name: '库存批次 · 磷酸奥司他韦胶囊' })).toBeNull()
  })
})
