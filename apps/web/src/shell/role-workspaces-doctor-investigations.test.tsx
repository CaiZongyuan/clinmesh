// @vitest-environment jsdom

import {
  act,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import type {
  ImagingRequest,
  ImagingServiceSnapshot,
  LaboratoryRequest,
  PathologyRequest,
  PathologyServiceSnapshot,
} from '@clinmesh/contracts/his'
import { QueryClientProvider } from '@tanstack/react-query'
import {
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { DoctorWorkspace } from '../features/outpatient/doctor-workspace.tsx'
import { createWebQueryClient, WebApp } from './web-app.tsx'
import userEvent from '@testing-library/user-event'
import {
  syntheticOutpatientPrice,
  forbiddenChineseClinicalUiTerms,
  forbiddenEnglishClinicalUiTerms,
  doctorTriage,
  doctorPresentation,
  structuredClinicalDocument,
  virtualPatientPresentation,
  doctorSession,
  cashierSession,
  commandResponse,
  completionPreview,
  pagination,
  prerequisiteSatisfiedOutpatientSlice,
  documentQualityFetch,
  stubEmptyDoctorWorkspace,
  stubLaboratoryReportPolling,
  stubRecordingWorkspace,
  openRoleConsultationWindow,
  openRoleWorkspaceTab,
  registerRoleWorkspaceDomHooks,
} from './role-workspaces.fixture.ts'

describe('role workspaces: doctor dialogue, investigations, and billing', { timeout: 15_000 }, () => {
  registerRoleWorkspaceDomHooks()

  it.each([true, false])('restores dialogue and editable records with recorded triage=%s', async hasTriage => {
    const patient = {
      birthDate: '1988-03-16',
      gender: 'female',
      id: 'candidate-patient-001',
      identifier: 'CM-SYN-CANDIDATE-001',
      name: '合成候选患者林晓',
      synthetic: true,
      versionId: '1',
    }
    let consultationVersion = 2
    const opening = {
      id: 'opening', kind: 'text', messageText: '昨天傍晚开始发热，最高量到 38.7 °C。',
      personaRevision: 1, recordedAt: '2026-08-24T09:00:00+08:00', reportReference: null,
      sequence: 1, source: 'persona-opening', speaker: 'patient',
    }
    let turns: Array<Omit<typeof opening, 'personaRevision'> & { personaRevision: number | null }> = [opening]
    let releaseAnswer: (() => void) | undefined
    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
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
            caseId: 'case-direct',
            encounterId: 'encounter-direct',
            encounterVersion: '1',
            patient,
            presentation: hasTriage ? virtualPatientPresentation : null,
            status: 'first-visit',
            taskId: 'task-doctor-direct',
            taskVersion: '1',
          }],
          ...pagination(1),
        })
      }
      if (url.pathname === '/api/his/v1/doctor/cases/case-direct') {
        return Response.json({
          registrationNumber: null,
          allergies: [],
          caseId: 'case-direct',
          consultation: { turns, version: consultationVersion },
          encounter: { id: 'encounter-direct', status: 'in-progress', versionId: '1' },
          patient,
          presentation: hasTriage ? virtualPatientPresentation : null,
          priorFacts: [],
          status: 'first-visit',
          taskId: 'task-doctor-direct',
          taskVersion: '1',
        })
      }
      if (url.pathname === '/api/his/v1/encounters/encounter-direct/actions/ask-consultation-question') {
        expect(init?.method).toBe('POST')
        expect(new Headers(init?.headers).get('idempotency-key')).toBeTruthy()
        expect(JSON.parse(String(init?.body))).toEqual({
          expectedVersions: {
            'Encounter/encounter-direct': '1',
            'Task/task-doctor-direct': '1',
          },
          input: {
            expectedConsultationVersion: 2,
            message: '除了发热，还有哪里不舒服？',
          },
        })
        const doctorTurn = {
          ...opening, id: 'doctor-turn', messageText: '除了发热，还有哪里不舒服？',
          personaRevision: null, sequence: 2, source: 'doctor-typed', speaker: 'doctor',
        }
        consultationVersion = 3
        turns = [...turns, doctorTurn]
        return new Promise<Response>(resolve => {
          releaseAnswer = () => {
            const patientTurn = {
              ...opening, id: 'patient-turn', messageText: '咽痛，吞咽时更明显，没有气促。',
              sequence: 3, source: 'patient-agent',
            }
            consultationVersion = 4
            turns = [...turns, patientTurn]
            resolve(Response.json(commandResponse({ caseId: 'case-direct', consultationVersion, doctorTurn, patientTurn })))
          }
        })
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)

    const banner = await screen.findByRole('region', { name: '当前患者' })
    expect(within(banner).queryByText('昨天傍晚开始发热，最高量到 38.7 °C。')).toBeNull()
    if (!hasTriage) expect(within(banner).getByText('主诉：未记录', { exact: true })).toBeTruthy()
    const consultationRegion = await openRoleConsultationWindow(user)
    expect(within(consultationRegion).getByText('昨天傍晚开始发热，最高量到 38.7 °C。')).toBeTruthy()
    const composer = within(consultationRegion).getByRole('group', { name: '向患者提问' })
    await user.type(within(composer).getByRole('textbox', { name: '向患者提问' }), '除了发热，还有哪里不舒服？')
    await user.click(within(composer).getByRole('button', { name: '向患者提问' }))

    const pendingButton = await screen.findByRole('button', { name: '正在等待患者回答' })
    expect((pendingButton as HTMLButtonElement).disabled).toBe(true)
    expect(within(consultationRegion).getByText('除了发热，还有哪里不舒服？')).toBeTruthy()
    expect(within(consultationRegion).getByRole('status').textContent).toContain('患者正在输入')
    await act(async () => releaseAnswer?.())
    expect(await screen.findByText('咽痛，吞咽时更明显，没有气促。')).toBeTruthy()
    expect(screen.getByText('昨天傍晚开始发热，最高量到 38.7 °C。')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '收起问诊悬浮窗' }))
    await openRoleWorkspaceTab(user, '病历记录')
    const record = await screen.findByRole('region', { name: '结构化病历' })
    expect(record).toBeTruthy()
    if (!hasTriage) {
      expect((within(record).getByLabelText('主诉') as HTMLTextAreaElement).value).toBe('')
      expect((within(record).getByLabelText('体格检查') as HTMLTextAreaElement).value).toBe('')
    }
    expect(within(record).queryByText('咽痛，吞咽时更明显，没有气促。')).toBeNull()
    const reopened = await openRoleConsultationWindow(user)
    expect(await within(reopened).findByText('咽痛，吞咽时更明显，没有气促。')).toBeTruthy()
  })

  it('keeps the Consultation Record visible when a question version conflicts', async () => {
    const patient = {
      birthDate: '1988-03-16',
      gender: 'female',
      id: 'candidate-patient-001',
      identifier: 'CM-SYN-CANDIDATE-001',
      name: '合成候选患者林晓',
      synthetic: true,
      versionId: '1',
    }
    const question = { code: 'symptom-onset', text: '什么时候开始发热？' }
    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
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
            caseId: 'case-direct',
            encounterId: 'encounter-direct',
            encounterVersion: '1',
            patient,
            presentation: virtualPatientPresentation,
            status: 'first-visit',
            taskId: 'task-doctor-direct',
            taskVersion: '1',
          }],
          ...pagination(1),
        })
      }
      if (url.pathname === '/api/his/v1/doctor/cases/case-direct') {
        return Response.json({
          registrationNumber: null,
          allergies: [],
          caseId: 'case-direct',
          consultation: { turns: [], version: 1 },
          encounter: { id: 'encounter-direct', status: 'in-progress', versionId: '1' },
          patient,
          presentation: virtualPatientPresentation,
          priorFacts: [],
          status: 'first-visit',
          taskId: 'task-doctor-direct',
          taskVersion: '1',
        })
      }
      if (url.pathname === '/api/his/v1/encounters/encounter-direct/actions/ask-consultation-question') {
        return Response.json({
          error: {
            code: 'WORKFLOW_CONFLICT',
            message: 'The Consultation Record version has changed',
          },
        }, { status: 409 })
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)

    await openRoleConsultationWindow(user)
    await user.type(await screen.findByRole('textbox', { name: '向患者提问' }), question.text)
    await user.click(screen.getByRole('button', { name: '向患者提问' }))

    expect(await screen.findByText('操作冲突')).toBeTruthy()
    expect(screen.getByText('当前业务状态或前置条件不满足，请核对病例信息后重试。')).toBeTruthy()
    expect(screen.getByText('暂无问诊记录')).toBeTruthy()
    expect(screen.getByRole('textbox', { name: '向患者提问' })).toBeTruthy()
  })

  it('clears the send error after retry succeeds and allows the next doctor message', async () => {
    const patient = {
      birthDate: '1988-03-16',
      gender: 'female',
      id: 'candidate-patient-001',
      identifier: 'CM-SYN-CANDIDATE-001',
      name: '合成候选患者林晓',
      synthetic: true,
      versionId: '1',
    }
    const question = { code: 'symptom-onset', text: '什么时候开始发热？' }
    let failed = false
    let recovered = false
    const doctorTurn = { id: 'doctor-turn', kind: 'text', messageText: question.text, personaRevision: null,
      recordedAt: '2026-09-16T09:00:00+08:00', reportReference: null, sequence: 1, source: 'doctor-typed', speaker: 'doctor' }
    const patientTurn = { ...doctorTurn, id: 'patient-turn', messageText: '昨天傍晚开始的。', personaRevision: 1, sequence: 2, source: 'patient-agent', speaker: 'patient' }

    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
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
            caseId: 'case-direct',
            encounterId: 'encounter-direct',
            encounterVersion: '1',
            patient,
            presentation: virtualPatientPresentation,
            status: 'first-visit',
            taskId: 'task-doctor-direct',
            taskVersion: '1',
          }],
          ...pagination(1),
        })
      }
      if (url.pathname === '/api/his/v1/doctor/cases/case-direct') {
        return Response.json({
          registrationNumber: null,
          allergies: [],
          caseId: 'case-direct',
          clinicalDocument: {
            draft: { ...structuredClinicalDocument, updatedAt: '2026-09-20T08:00:00Z', version: 1 },
            signed: [],
          },
          consultation: { turns: recovered ? [doctorTurn, patientTurn] : failed ? [doctorTurn] : [], version: recovered ? 3 : failed ? 2 : 1,
            ...(failed && !recovered ? { replyAttempt: { doctorTurnId: doctorTurn.id, status: 'failed',
              startedAt: '2026-09-16T09:00:00.000Z', deadlineAt: '2026-09-16T09:00:30.000Z', errorCode: 'AI_AUTH_FAILED' } } : {}),
          },
          consultationRecording: { hasSavedDraft: true, version: 1, status: 'idle', additions: [] },
          encounter: { id: 'encounter-direct', status: 'in-progress', versionId: '1' },
          patient,
          presentation: virtualPatientPresentation,
          priorFacts: [],
          status: 'first-visit',
          taskId: 'task-doctor-direct',
          taskVersion: '1',
        })
      }
      if (url.pathname === '/api/his/v1/encounters/encounter-direct/actions/retry-consultation-reply') {
        recovered = true
        return Response.json(commandResponse({ caseId: 'case-direct', consultationVersion: 3, patientTurn }))
      }
      if (url.pathname === '/api/his/v1/encounters/encounter-direct/actions/ask-consultation-question') {
        failed = true
        return Response.json({
          error: {
            code: 'AI_AUTH_FAILED',
            message: 'private-provider-credential',
          },
        }, { status: 503 })
      }
      if (url.pathname === '/api/his/v1/encounters/encounter-direct/completion') {
        return Response.json(completionPreview('encounter-direct'))
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)

    await openRoleConsultationWindow(user)
    await user.type(await screen.findByRole('textbox', { name: '向患者提问' }), question.text)
    await user.click(screen.getByRole('button', { name: '向患者提问' }))
    expect(await screen.findByText('患者回答失败。重试将使用当前 ClinMesh 模型设置。')).toBeTruthy()
    expect(await screen.findByText(/模型认证或访问被拒绝/)).toBeTruthy()
    expect(screen.queryByText('private-provider-credential')).toBeNull()
    await user.click(await screen.findByRole('button', { name: '重试患者回答' }))
    expect(await screen.findByText('昨天傍晚开始的。')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    expect((screen.getByRole('textbox', { name: '向患者提问' }) as HTMLTextAreaElement).disabled).toBe(false)
  })

  it('shows the doctor queue without the retired Virtual Patient entry point', async () => {
    stubEmptyDoctorWorkspace()

    render(<WebApp />)

    await screen.findAllByText('当前没有在诊病例')
    await userEvent.setup().click(await screen.findByRole('tab', { name: '待诊' }))
    expect(await screen.findAllByText('当前无待诊病例')).toBeTruthy()
    expect(screen.getByText('已完成的交接会从当前队列移除。')).toBeTruthy()
    expect(screen.queryByRole('tab', { name: /候选患者/ })).toBeNull()
    expect(document.body.textContent).not.toMatch(forbiddenChineseClinicalUiTerms)
  })

  it('keeps refreshing the doctor case while an imaging request is waiting for its report', async () => {
    window.history.replaceState(null, '', '/consultation')
    const queueItem = {
      registrationNumber: null,
      caseId: 'case-1', encounterId: 'encounter-1', encounterVersion: '1',
      patient: {
        id: 'patient-1', identifier: 'CM-SYN-001', name: '合成测试患者',
        birthDate: '1988-03-16', gender: 'female', synthetic: true, versionId: '1',
      },
      presentation: doctorPresentation, status: 'first-visit', taskId: 'task-1', taskVersion: '1',
    }
    const issued = {
      id: 'imaging-request-1',
      indication: '咳嗽两周',
      service: {
        applicability: '成人胸部疾病的评估与随访；不含增强扫描', bodySite: '胸部', code: 'CT-CHEST-PLAIN',
        department: '放射科', examCode: 'chest-ct-plain', id: 'imaging-chest-ct-plain', method: '平扫（不使用造影剂）',
        modality: 'CT', name: '胸部 CT 平扫', reportSections: ['technique', 'findings', 'impression'], version: 1,
      },
      serviceRequestId: 'service-request-1',
      serviceRequestVersion: '1',
      status: 'issued',
      taskId: 'imaging-task-1',
      taskVersion: '1',
      version: 1,
    }
    const reported = {
      ...issued,
      report: {
        diagnosticReportId: 'imaging-report-1', diagnosticReportVersion: '1',
        examinedAt: '2026-06-01T10:00:00+08:00', findings: '双肺未见明确结节。', impression: '胸部 CT 平扫未见明确肺结节。',
        issuedAt: '2026-06-01T10:00:00+08:00', revisionNumber: 1, status: 'final', studyId: 'study-1',
        technique: '胸部 CT 平扫，轴位。',
      },
      status: 'reported',
      version: 4,
    }
    let detailReads = 0
    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (path === '/api/auth/context') return Response.json(doctorSession)
      if (path === '/api/his/v1/catalogs/clinical') return Response.json({ laboratory: [], medications: [], prescriptionConclusionSupported: true })
      if (path === '/api/his/v1/doctor/queue') return Response.json({ items: [queueItem], ...pagination(1) })
      if (path === '/api/his/v1/doctor/cases/case-1') {
        detailReads += 1
        return Response.json({
          ...queueItem, allergies: [], consultation: { turns: [], version: 1 },
          encounter: { id: 'encounter-1', status: 'in-progress', versionId: '1' },
          // 放射系统在后台执行并发布报告：第三次读取起申请已有报告。
          imagingRequests: { draftVersion: 2, requests: [detailReads < 3 ? issued : reported] }, priorFacts: [],
        })
      }
      if (path.endsWith('/imaging-services')) return Response.json({ items: [] })
      if (path.endsWith('/completion')) return Response.json(completionPreview('encounter-1'))
      throw new Error(`Unexpected request: ${path}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)

    await openRoleWorkspaceTab(user, '检验检查')
    await user.click(screen.getByRole('tab', { name: '放射检查 1' }))
    expect(await within(screen.getByRole('region', { name: '申请列表' })).findByRole('button', { name: `${issued.service.name} 已开具` })).toBeTruthy()
    // 医生没有任何操作，报告到达后页面自行出现。
    expect(await screen.findByText('胸部 CT 平扫未见明确肺结节。', {}, { timeout: 8_000 })).toBeTruthy()
    expect(within(screen.getByRole('region', { name: '申请列表' })).getByRole('button', { name: `${issued.service.name} 已报告` })).toBeTruthy()
  }, 15_000)

  it('uses clinical operator language for the English doctor empty state', async () => {
    localStorage.setItem('clinmesh.preferences:v1', JSON.stringify({
      locale: 'en-US',
      theme: 'light',
    }))
    stubEmptyDoctorWorkspace()

    render(<WebApp />)

    await screen.findAllByText('No cases in care')
    await userEvent.setup().click(await screen.findByRole('tab', { name: 'Waiting' }))
    expect(await screen.findAllByText('No cases awaiting consultation')).toBeTruthy()
    expect(screen.getByText('Completed handoffs leave the active queue.')).toBeTruthy()
    expect(screen.queryByRole('tab', { name: /Candidate patients/ })).toBeNull()
    expect(screen.getByRole('main').textContent).not.toMatch(forbiddenEnglishClinicalUiTerms)
  })


  it.each(['imaging', 'pathology'] as const)('keeps the active investigation form when a late %s issuance completes', async category => {
    window.history.replaceState(null, '', '/consultation')
    const imagingService: ImagingServiceSnapshot = {
      outpatientBilling: syntheticOutpatientPrice,
      applicability: '成人胸部疾病的评估与随访；不含增强扫描', bodySite: '胸部', code: 'CT-CHEST-PLAIN',
      department: '放射科', examCode: 'chest-ct-plain', id: 'imaging-chest-ct-plain', method: '平扫（不使用造影剂）',
      modality: 'CT', name: '胸部 CT 平扫', reportSections: ['technique', 'findings', 'impression'], version: 1,
    }
    const pathologyService: PathologyServiceSnapshot = {
      outpatientBilling: syntheticOutpatientPrice,
      applicability: '既往乳腺手术切除标本切片的会诊复核', bodySite: '乳腺', code: 'PATH-BREAST-SLIDE-CONSULT',
      department: '病理科', examCode: 'breast-slide-consultation', id: 'pathology-breast-slide-consultation',
      name: '乳腺切片病理会诊', reportSections: ['specimen', 'microscopy', 'diagnosis', 'immunohistochemistry', 'note'],
      specimenType: '既往手术切除标本的石蜡切片', stain: 'HE', version: 1,
    }
    const sourceProcedure = {
      code: '392021009', display: '乳房肿块切除术', performedAt: '2022-04-01T08:00:00+08:00',
      sourceReference: 'urn:uuid:procedure-0',
    }
    const initialImagingRequest: ImagingRequest = {
      id: 'imaging-request-old', indication: '咳嗽两周', previousReports: [], service: imagingService,
      serviceRequestId: 'imaging-service-request-old', serviceRequestVersion: '1', status: 'cancelled',
      taskId: 'imaging-task-old', taskVersion: '1', version: 1,
    }
    const initialPathologyRequest: PathologyRequest = {
      id: 'pathology-request-old', purpose: '外院手术切片复核', previousReports: [], service: pathologyService,
      serviceRequestId: 'pathology-service-request-old', serviceRequestVersion: '1', sourceProcedure, status: 'cancelled',
      taskId: 'pathology-task-old', taskVersion: '1', version: 1,
    }
    const newRequest = category === 'imaging'
      ? { ...initialImagingRequest, id: 'imaging-request-new', serviceRequestId: 'imaging-service-request-new', taskId: 'imaging-task-new', status: 'issued' as const }
      : { ...initialPathologyRequest, id: 'pathology-request-new', serviceRequestId: 'pathology-service-request-new', taskId: 'pathology-task-new', status: 'issued' as const }
    const queueItem = {
      registrationNumber: null,
      caseId: 'case-late-investigation', encounterId: 'encounter-late-investigation', encounterVersion: '1',
      patient: { id: 'patient-late-investigation', identifier: 'CM-SYN-LATE', name: '合成迟到检查患者',
        birthDate: '1988-03-16', gender: 'female', synthetic: true, versionId: '1' },
      presentation: doctorPresentation, status: 'first-visit', taskId: 'task-late-investigation', taskVersion: '1',
    }
    let issued = false
    let releaseIssue: (() => void) | undefined
    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (path === '/api/auth/context') return Response.json(doctorSession)
      if (path.endsWith('/catalogs/clinical')) return Response.json({ laboratory: [], medications: [], prescriptionConclusionSupported: true })
      if (path.endsWith('/doctor/queue')) return Response.json({ items: [queueItem], ...pagination(1) })
      if (path.endsWith('/cases/case-late-investigation')) return Response.json({
        ...queueItem, ...prerequisiteSatisfiedOutpatientSlice, allergies: [], consultation: { turns: [], version: 1 }, priorFacts: [],
        encounter: { id: queueItem.encounterId, status: 'in-progress', versionId: '1' },
        laboratoryRequests: { draftVersion: 0, reportingSupported: true, requests: [] },
        imagingRequests: {
          draftVersion: issued && category === 'imaging' ? 2 : 1,
          ...(issued && category === 'imaging' ? {} : { draft: { indication: '咳嗽两周', service: imagingService } }),
          requests: category === 'imaging' ? [initialImagingRequest, ...(issued ? [newRequest] : [])] : [],
        },
        pathologyRequests: {
          draftVersion: issued && category === 'pathology' ? 2 : 1,
          ...(issued && category === 'pathology' ? {} : { draft: { purpose: '外院手术切片复核', service: pathologyService, sourceProcedure } }),
          requests: category === 'pathology' ? [initialPathologyRequest, ...(issued ? [newRequest] : [])] : [],
        },
      })
      if (path.endsWith('/reference-catalogs/laboratory')) return Response.json({ items: [], ...pagination(0) })
      if (path.endsWith('/imaging-services')) return Response.json({ items: [{ available: true, service: imagingService }] })
      if (path.endsWith('/pathology-services')) return Response.json({ items: [{ available: true, service: pathologyService, sourceProcedures: [sourceProcedure] }] })
      if (path.endsWith('/completion')) return Response.json(completionPreview(queueItem.encounterId))
      if (path.endsWith(`/recommendations/${category}/actions/confirm`)) {
        expect(init?.method).toBe('POST')
        expect(JSON.parse(String(init?.body))).toEqual({
          expectedVersions: { [`Encounter/${queueItem.encounterId}`]: '1' }, input: { expectedDraftVersion: 1, resolveExistingDraft: true, selections: [category === 'imaging'
            ? { source: 'manual', kind: category, serviceId: imagingService.id, indication: '咳嗽两周',
              reviewedService: { id: imagingService.id, version: 1, outpatientBilling: syntheticOutpatientPrice } }
            : { source: 'manual', kind: category, serviceId: pathologyService.id, sourceProcedureReference: sourceProcedure.sourceReference, purpose: '外院手术切片复核',
              reviewedService: { id: pathologyService.id, version: 1, outpatientBilling: syntheticOutpatientPrice } }] },
        })
        return new Promise<Response>(resolve => {
          releaseIssue = () => {
            issued = true
            resolve(Response.json(commandResponse({ kind: category, draftVersion: 2, encounterVersion: '1', recordIds: [newRequest.id] })))
          }
        })
      }
      throw new Error(`Unexpected request: ${path}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)
    await openRoleWorkspaceTab(user, '检验检查')
    const originalCategory = category === 'imaging' ? '放射检查' : '病理会诊'
    const otherCategory = category === 'imaging' ? '病理会诊' : '放射检查'
    const otherField = category === 'imaging' ? '会诊目的' : '检查指征'
    await user.click(screen.getByRole('tab', { name: `${originalCategory} 1` }))
    await user.click(screen.getByRole('button', { name: /^开具选中项目/ }))
    await waitFor(() => expect(releaseIssue).toBeDefined())
    expect(screen.queryByRole('dialog')).toBeNull()
    await user.click(screen.getByRole('tab', { name: `${otherCategory} 0` }))
    // 另一分类中尚未加入的表单不受原开立迟到结果影响。
    await user.click(screen.getByRole('button', { name: category === 'imaging'
      ? '添加病理会诊'
      : '添加放射检查' }))
    const otherComposer = within(await screen.findByRole('dialog'))
    await user.click(otherComposer.getByRole('button', { name: category === 'imaging' ? new RegExp(`^${pathologyService.name}`) : /^胸部 CT 平扫/ }))
    const input = await otherComposer.findByRole('textbox', { name: otherField })
    await user.clear(input)
    await user.type(input, '另一分类尚未保存的申请信息')
    await act(async () => { releaseIssue?.() })
    await waitFor(() => expect(screen.getAllByRole('tab', { hidden: true }).find(tab => tab.textContent?.startsWith(originalCategory))?.textContent).toMatch(/2$/))
    // 迟到开具只刷新原分类，另一分类弹窗内未保存的输入保持不动。
    expect((otherComposer.getByRole('textbox', { name: otherField }) as HTMLTextAreaElement).value).toBe('另一分类尚未保存的申请信息')
    expect(screen.getByRole('tab', { name: `${otherCategory} 0`, hidden: true }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('region', { name: category === 'imaging' ? '开具病理会诊' : '开具放射申请', hidden: true })).toBeTruthy()
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '关闭' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await user.click(await screen.findByRole('tab', { name: `${originalCategory} 2` }))
    const list = screen.getByRole('region', { name: '申请列表' })
    const serviceName = category === 'imaging' ? imagingService.name : pathologyService.name
    const issuedStatus = category === 'imaging' ? '已开具' : '已开立'
    const prepared = screen.getByRole('region', { name: category === 'imaging' ? '待开具放射检查' : '待开具病理会诊' })
    expect(within(prepared).queryByRole('checkbox', { name: `选择${serviceName}` })).toBeNull()
    expect(within(list).getByRole('button', { name: `${serviceName} ${issuedStatus}` }).getAttribute('aria-pressed')).toBe('true')
    expect(within(list).getByRole('button', { name: `${serviceName} 已取消` }).getAttribute('aria-pressed')).toBe('false')
  })

  it.each([false, true])('keeps each investigation catalog inside its composer dialog and recovers a failed read=%s', async failFirstRead => {
    window.history.replaceState(null, '', '/consultation')
    let laboratoryReads = 0
    const patient = {
      id: 'patient-investigation', identifier: 'CM-SYN-INV', name: '合成检查患者',
      birthDate: '1988-03-16', gender: 'female', synthetic: true, versionId: '1',
    }
    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (path === '/api/auth/context') return Response.json(doctorSession)
      if (path.endsWith('/catalogs/clinical')) return Response.json({ laboratory: [], medications: [], prescriptionConclusionSupported: true })
      if (path.endsWith('/doctor/queue')) return Response.json({
        items: [{ registrationNumber: null, caseId: 'case-investigation', encounterId: 'encounter-investigation', encounterVersion: '1',
          patient, presentation: doctorPresentation, status: 'first-visit', taskId: 'task-investigation', taskVersion: '1' }],
        ...pagination(1),
      })
      if (path.endsWith('/cases/case-investigation')) return Response.json({
        registrationNumber: null,
        allergies: [], caseId: 'case-investigation', consultation: { turns: [], version: 1 },
        encounter: { id: 'encounter-investigation', status: 'in-progress', versionId: '1' },
        laboratoryRequests: { draftVersion: 0, reportingSupported: true, requests: [] },
        imagingRequests: { draftVersion: 0, requests: [] }, pathologyRequests: { draftVersion: 0, requests: [] },
        patient, presentation: doctorPresentation, priorFacts: [], status: 'first-visit', taskId: 'task-investigation', taskVersion: '1',
      })
      if (path.endsWith('/reference-catalogs/laboratory')) {
        laboratoryReads += 1
        if (failFirstRead && laboratoryReads === 1) return Response.json({ error: { code: 'INTERNAL_ERROR', message: 'Synthetic directory unavailable' } }, { status: 503 })
        return Response.json({ items: [], ...pagination(0) })
      }
      if (path.endsWith('/imaging-services')) return Response.json({ items: [] })
      if (path.endsWith('/pathology-services')) return Response.json({ items: [] })
      if (path.endsWith('/completion')) return Response.json(completionPreview('encounter-investigation'))
      throw new Error(`Unexpected request: ${path}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)
    await openRoleWorkspaceTab(user, '检验检查')
    const categories = screen.getByRole('tablist', { name: '检查分类' })
    expect(within(categories).getByRole('tab', { name: '检验 0' }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('tabpanel', { name: '检验 0' })).toBeTruthy()
    // 弹窗合同：检验目录在「添加检验」弹窗内检索，页面主列不再常驻目录。
    await user.click(screen.getByRole('button', { name: '添加检验' }))
    const laboratoryComposer = within(await screen.findByRole('dialog'))
    expect(await laboratoryComposer.findByLabelText('搜索检验目录')).toBeTruthy()
    if (failFirstRead) {
      expect(await laboratoryComposer.findByText('无法加载本院检验目录')).toBeTruthy()
      const failure = laboratoryComposer.getByText('无法加载本院检验目录').closest<HTMLElement>('[role="alert"]')
      if (failure === null) throw new Error('Missing hospital catalog failure notice')
      await user.click(within(failure).getByRole('button', { name: '重试' }))
      await waitFor(() => expect(laboratoryReads).toBe(2))
      await waitFor(() => expect(laboratoryComposer.queryByText('无法加载本院检验目录')).toBeNull())
    }
    expect(await laboratoryComposer.findByLabelText('搜索检验目录')).toBeTruthy()
    await user.click(laboratoryComposer.getByRole('button', { name: '关闭' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByRole('button', { name: '添加检验' })).toBeTruthy()
    expect(screen.queryByText('尚未选择检验项目')).toBeNull()
    expect(screen.queryByRole('region', { name: '申请列表' })).toBeNull()
    expect(within(screen.getByRole('tabpanel', { name: '检验 0' })).queryByText('暂无已开具申请，可取消或重试的申请将在这里显示。')).toBeNull()
    await user.click(within(categories).getByRole('tab', { name: '放射检查 0' }))
    expect(screen.queryByRole('textbox', { name: '搜索检验目录' })).toBeNull()
    // 弹窗合同：放射目录在「添加放射检查」弹窗内检索。
    await user.click(screen.getByRole('button', { name: '添加放射检查' }))
    expect(await screen.findByLabelText('搜索放射目录')).toBeTruthy()
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '关闭' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await user.click(within(categories).getByRole('tab', { name: '病理会诊 0' }))
    expect(screen.queryByRole('textbox', { name: '搜索放射目录' })).toBeNull()
    // 弹窗合同：病理目录在「添加病理会诊」弹窗内检索。
    await user.click(screen.getByRole('button', { name: '添加病理会诊' }))
    expect(await screen.findByLabelText('搜索病理目录')).toBeTruthy()
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '关闭' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await user.click(within(categories).getByRole('tab', { name: '检验 0' }))
    expect(screen.getByRole('button', { name: '添加检验' })).toBeTruthy()
    expect(screen.queryByText('尚未选择检验项目')).toBeNull()
  }, 15_000)

  const laboratoryTestCatalog = {
        items: [{
          id: 'lab-cbc', serviceKind: 'laboratory', localCode: 'SYN-CBC', nameZh: '血常规', nameEn: 'Complete blood count',
          version: 1, doctorOrderable: true, allowedIndicationCodes: ['fever'], componentServiceIds: [], executingDepartmentId: 'department-laboratory',
          outpatientBilling: syntheticOutpatientPrice,
          priceFen: 2500, tatMinutes: 20, specimen: { code: 'blood', display: '血液' }, referenceReleaseId: 'synthetic-release',
          referenceConcept: { code: '6690-2', display: '白细胞计数', id: 'synthetic-wbc', sourceLocator: 'synthetic:0', system: 'http://loinc.org', version: '1' },
          reportDefinition: { conclusionTemplate: '合成检验完成', results: [{
            referenceConcept: { code: '6690-2', display: '白细胞计数', id: 'synthetic-wbc', sourceLocator: 'synthetic:0', system: 'http://loinc.org', version: '1' },
            valueType: 'quantity', referenceRange: { low: 3.5, high: 9.5, text: '3.5-9.5' }, unit: { code: '10*9/L', display: '10^9/L', system: 'http://unitsofmeasure.org' },
          }] },
        }], ...pagination(1),
      }

  it('saves the manual indication from a Reference-only laboratory directory instead of restoring the persisted indication', async () => {
    stubRecordingWorkspace('pause')
    const originalFetch = globalThis.fetch
    const service = { ...laboratoryTestCatalog.items[0]!, allowedIndicationCodes: ['fever', 'clinical-evaluation'] }
    let indicationCode = 'fever'
    let draftVersion = 1
    const saves: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async (request: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(request), 'http://localhost').pathname
      if (path.endsWith('/reference-catalogs/laboratory')) return Response.json({ items: [service], ...pagination(1) })
      if (path === '/api/his/v1/encounters/encounter-recording/laboratory-request/draft') {
        const body = JSON.parse(String(init?.body))
        expect(init?.method).toBe('PUT')
        saves.push(body)
        indicationCode = body.input.indicationCode
        draftVersion += 1
        return Response.json(commandResponse({ caseId: 'case-recording', draftVersion }))
      }
      const response = await originalFetch(request, init)
      if (path !== '/api/his/v1/doctor/cases/case-recording') return response
      return Response.json({ ...await response.json(), laboratoryRequests: { draftVersion, reportingSupported: true, requests: [],
        draft: { catalogItemId: service.id, indicationCode, laboratoryService: service } } })
    }))
    const user = userEvent.setup()
    render(<QueryClientProvider client={createWebQueryClient()}><DoctorWorkspace locale="zh-CN" session={doctorSession} /></QueryClientProvider>)
    await openRoleWorkspaceTab(user, '检验检查')
    const panel = screen.getByRole('region', { name: '待开具检验' })
    expect(within(panel).getByText('发热')).toBeTruthy()
    await user.click(within(panel).getByRole('button', { name: '调整' }))
    const edit = screen.getByRole('dialog', { name: '调整项目' })
    await user.click(within(edit).getByRole('combobox', { name: '检查目的' }))
    await user.click(await screen.findByRole('option', { name: '临床评估' }))
    await user.click(within(edit).getByRole('button', { name: '保留本次调整' }))
    expect(saves).toEqual([])
    expect(within(panel).getByText('临床评估')).toBeTruthy()
    // 弹窗合同：适应证展示在草稿卡片上，页面不再提供适应证下拉。
    expect(within(panel).getByText('临床评估')).toBeTruthy()
  })

  async function renderLaboratoryRequestCorrections() {
    window.history.replaceState(null, '', '/consultation')
    const effects = { cancellations: 0, draftDeletions: 0 }
    let draft: { catalogItemId: string; indicationCode: string } | undefined = {
      catalogItemId: 'lab-cbc',
      indicationCode: 'fever',
    }
    let draftVersion = 1
    const request = (
      status: 'accepted' | 'acknowledged' | 'cancelled' | 'generation-failed' | 'in-progress' | 'issued' | 'reported',
      index: number,
    ): LaboratoryRequest => ({
      catalogItemId: index % 2 === 0 ? 'lab-cbc' : 'lab-crp',
      id: `laboratory-request-${index}`,
      indicationCode: 'fever',
      previousReports: [],
      serviceRequestId: `service-request-${index}`,
      serviceRequestVersion: '1',
      status,
      taskId: `task-laboratory-${index}`,
      taskVersion: status === 'issued' ? '1' : status === 'generation-failed' ? '4' : '2',
      version: status === 'issued' ? 1 : status === 'generation-failed' ? 4 : 2,
    })
    const reportedRequest: LaboratoryRequest = {
      ...request('reported', 4),
      report: {
        conclusion: '白细胞计数升高，其余血常规指标在参考范围内。',
        diagnosticReportId: 'diagnostic-report-cbc-1',
        diagnosticReportVersion: '1',
        issuedAt: '2026-08-24T09:00:00+08:00',
        revisionNumber: 1,
        results: [{
          code: '6690-2',
          display: '白细胞计数',
          interpretation: 'high',
          observationId: 'observation-wbc-1',
          referenceRange: { high: 9.5, low: 3.5, text: '3.5-9.5 x10^9/L' },
          unit: {
            code: '10*9/L',
            display: '10^9/L',
            system: 'http://unitsofmeasure.org',
          },
          value: 11.2,
        }, {
          code: '718-7',
          display: '血红蛋白',
          interpretation: 'normal',
          observationId: 'observation-hgb-1',
          referenceRange: { high: 150, low: 115, text: '115-150 g/L' },
          unit: {
            code: 'g/L',
            display: 'g/L',
            system: 'http://unitsofmeasure.org',
          },
          value: 135,
        }],
        specimenId: 'specimen-cbc-1',
        status: 'final',
      },
    }
    const acknowledgedRequest: LaboratoryRequest = {
      ...request('acknowledged', 5),
      previousReports: [{
        conclusion: 'C 反应蛋白升高。',
        diagnosticReportId: 'diagnostic-report-crp-previous',
        diagnosticReportVersion: '1',
        issuedAt: '2026-08-24T08:55:00+08:00',
        revisionNumber: 1,
        results: [{
          code: '1988-5',
          display: 'C 反应蛋白',
          interpretation: 'high',
          observationId: 'observation-crp-previous',
          referenceRange: { high: 8, low: 3, text: '3-8 mg/L' },
          unit: {
            code: 'mg/L',
            display: 'mg/L',
            system: 'http://unitsofmeasure.org',
          },
          value: 12,
        }],
        specimenId: 'specimen-crp-1',
        status: 'final',
      }],
      report: {
        acknowledgement: {
          acknowledgedAt: '2026-08-24T09:05:00+08:00',
          acknowledgedBy: 'practitioner-outpatient-doctor',
          id: 'acknowledgement-crp-1',
        },
        conclusion: '复核后 C 反应蛋白正常。',
        diagnosticReportId: 'diagnostic-report-crp-1',
        diagnosticReportVersion: '1',
        issuedAt: '2026-08-24T09:00:00+08:00',
        revisionNumber: 2,
        revisionOfDiagnosticReportId: 'diagnostic-report-crp-previous',
        revisionReason: '复核仪器原始数据。',
        results: [{
          code: '1988-5',
          display: 'C 反应蛋白',
          interpretation: 'normal',
          observationId: 'observation-crp-1',
          referenceRange: { high: 8, low: 3, text: '3-8 mg/L' },
          unit: {
            code: 'mg/L',
            display: 'mg/L',
            system: 'http://unitsofmeasure.org',
          },
          value: 6,
        }],
        specimenId: 'specimen-crp-1',
        status: 'final',
      },
    }
    const generationFailedRequest: LaboratoryRequest = {
      ...request('generation-failed', 7),
      generationError: {
        code: 'INVESTIGATION_OUTPUT_INVALID',
        message: '模型判读与参考范围冲突',
      },
    }
    const unsupportedGenerationRequest: LaboratoryRequest = {
      ...request('generation-failed', 8),
      generationError: {
        code: 'INVESTIGATION_UNSUPPORTED',
        message: 'The requested investigation cannot be generated by the structured Investigation Agent',
      },
    }
    let requests: LaboratoryRequest[] = [
      request('issued', 1),
      request('accepted', 2),
      request('in-progress', 3),
      reportedRequest,
      acknowledgedRequest,
      request('cancelled', 6),
      generationFailedRequest,
      unsupportedGenerationRequest,
    ]
    const patient = {
      birthDate: '1988-03-16',
      gender: 'female',
      id: 'patient-virtual-1',
      identifier: 'CM-SYN-VP-001',
      name: '合成候选患者林晓',
      synthetic: true,
      versionId: '1',
    }
    const otherPatient = {
      birthDate: '1979-11-08',
      gender: 'male',
      id: 'patient-virtual-2',
      identifier: 'CM-SYN-VP-002',
      name: '合成候选患者周远',
      synthetic: true,
      versionId: '1',
    }
    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/auth/context') return Response.json(doctorSession)
      if (url.pathname === '/api/his/v1/catalogs/clinical') {
        return Response.json({
          laboratory: [{
            allowedIndicationCodes: ['fever'],
            contraindicatedAllergyCodes: [],
            id: 'lab-cbc',
            nameEn: 'Complete blood count',
            nameZh: '血常规',
            priceFen: 2500,
            version: 1,
          }, {
            allowedIndicationCodes: ['fever'],
            contraindicatedAllergyCodes: [],
            id: 'lab-crp',
            nameEn: 'C-reactive protein',
            nameZh: 'C 反应蛋白',
            priceFen: 4300,
            version: 1,
          }],
          medications: [],
          prescriptionConclusionSupported: true,
        })
      }
      if (url.pathname === '/api/his/v1/doctor/queue') {
        return Response.json({
          items: [{
            registrationNumber: null,
            caseId: 'case-virtual-1',
            encounterId: 'encounter-virtual-1',
            encounterVersion: '1',
            patient,
            presentation: virtualPatientPresentation,
            status: 'first-visit',
            taskId: 'task-doctor-virtual-1',
            taskVersion: '1',
          }, {
            registrationNumber: null,
            caseId: 'case-virtual-2',
            encounterId: 'encounter-virtual-2',
            encounterVersion: '1',
            patient: otherPatient,
            presentation: virtualPatientPresentation,
            status: 'first-visit',
            taskId: 'task-doctor-virtual-2',
            taskVersion: '1',
          }],
          ...pagination(2),
        })
      }
      if (url.pathname === '/api/his/v1/doctor/cases/case-virtual-1') {
        return Response.json({
          registrationNumber: null,
          ...prerequisiteSatisfiedOutpatientSlice,
          allergies: [],
          caseId: 'case-virtual-1',
          consultation: { turns: [], version: 1 },
          encounter: { id: 'encounter-virtual-1', status: 'in-progress', versionId: '1' },
          laboratoryRequests: {
            ...(draft === undefined ? {} : { draft }),
            draftVersion,
            reportingSupported: true,
            requests,
          },
          patient,
          presentation: virtualPatientPresentation,
          priorFacts: [],
          status: 'first-visit',
          taskId: 'task-doctor-virtual-1',
          taskVersion: '1',
        })
      }
      if (url.pathname === '/api/his/v1/doctor/cases/case-virtual-2') {
        return Response.json({
          registrationNumber: null,
          allergies: [],
          caseId: 'case-virtual-2',
          consultation: { turns: [], version: 1 },
          encounter: { id: 'encounter-virtual-2', status: 'in-progress', versionId: '1' },
          laboratoryRequests: {
            draftVersion: 2,
            reportingSupported: true,
            requests: [],
          },
          patient: otherPatient,
          presentation: virtualPatientPresentation,
          priorFacts: [],
          status: 'first-visit',
          taskId: 'task-doctor-virtual-2',
          taskVersion: '1',
        })
      }
      if (url.pathname === '/api/his/v1/laboratory-requests/laboratory-request-1/actions/cancel') {
        effects.cancellations += 1
        const body = JSON.parse(String(init?.body)) as unknown
        expect(body).toEqual({
          expectedVersions: {
            'ServiceRequest/service-request-1': '1',
            'Task/task-laboratory-1': '1',
          },
          input: { expectedRequestVersion: 1, reasonCode: 'no-longer-needed' },
        })
        if (effects.cancellations === 1) {
          return Response.json({
            error: {
              code: 'LABORATORY_REQUEST_NOT_CANCELLABLE',
              conflict: {
                currentStatus: 'accepted',
                currentVersion: '2',
                owner: 'laboratory-request',
                resource: 'LaboratoryRequest/laboratory-request-1',
              },
              message: 'The laboratory request cannot be cancelled from status "accepted"',
            },
          }, { status: 409 })
        }
        const issuedRequest = requests.find(request => request.id === 'laboratory-request-1')
        if (issuedRequest === undefined) throw new Error('Issued laboratory request was not found')
        const cancelled = {
          ...issuedRequest,
          serviceRequestVersion: '2',
          status: 'cancelled' as const,
          taskVersion: '2',
          version: 2,
        }
        requests = requests.map(request => request.id === cancelled.id ? cancelled : request)
        return Response.json({ ...commandResponse({ request: cancelled }), effects: [
          { kind: 'updated', reference: 'Task/task-laboratory-1', versionId: '2' },
          { kind: 'updated', reference: 'ServiceRequest/service-request-1', versionId: '2' },
        ] })
      }
      if (url.pathname === '/api/his/v1/laboratory-requests/laboratory-request-4/reports/diagnostic-report-cbc-1/actions/acknowledge') {
        expect(JSON.parse(String(init?.body))).toEqual({
          expectedVersions: { 'DiagnosticReport/diagnostic-report-cbc-1': '1' },
          input: { expectedRequestVersion: 2 },
        })
        const current = requests.find(request => request.id === 'laboratory-request-4')
        if (current?.report === undefined) throw new Error('Reported laboratory request was not found')
        const acknowledged = {
          ...current,
          report: {
            ...current.report,
            acknowledgement: {
              acknowledgedAt: '2026-08-24T09:06:00+08:00',
              acknowledgedBy: 'practitioner-outpatient-doctor',
              id: 'acknowledgement-cbc-1',
            },
          },
          status: 'acknowledged' as const,
          version: 3,
        }
        requests = requests.map(request => request.id === acknowledged.id ? acknowledged : request)
        return Response.json(commandResponse({
          acknowledgementId: acknowledged.report.acknowledgement.id,
          acknowledgedAt: acknowledged.report.acknowledgement.acknowledgedAt,
          acknowledgedBy: acknowledged.report.acknowledgement.acknowledgedBy,
          diagnosticReportId: acknowledged.report.diagnosticReportId,
          requestId: acknowledged.id,
          requestVersion: acknowledged.version,
          status: acknowledged.status,
        }))
      }
      if (url.pathname === '/api/his/v1/laboratory-requests/laboratory-request-7/actions/retry-generation') {
        expect(JSON.parse(String(init?.body))).toEqual({
          expectedVersions: { 'Task/task-laboratory-7': '4' },
          input: { expectedRequestVersion: 4 },
        })
        const retried = {
          ...generationFailedRequest,
          generationError: undefined,
          status: 'in-progress' as const,
          taskVersion: '5',
          version: 5,
        }
        const { generationError: _removed, ...withoutError } = retried
        requests = requests.map(request => request.id === withoutError.id ? withoutError : request)
        return Response.json({ ...commandResponse({ request: withoutError }), effects: [
          { kind: 'updated', reference: 'Task/task-laboratory-7', versionId: '5' },
        ] })
      }
      if (url.pathname.endsWith('/reference-catalogs/laboratory')) return Response.json(laboratoryTestCatalog)
      if (url.pathname === '/api/his/v1/encounters/encounter-virtual-2/laboratory-request/draft') return Response.json(commandResponse({ caseId: 'case-virtual-2', draftVersion: 3 }))
      if (url.pathname === '/api/his/v1/encounters/encounter-virtual-1/laboratory-request/draft') {
        effects.draftDeletions += 1
        expect(init?.method).toBe('DELETE')
        expect(JSON.parse(String(init?.body))).toEqual({
          expectedVersions: { 'Encounter/encounter-virtual-1': '1' },
          input: { expectedDraftVersion: 1 },
        })
        draft = undefined
        draftVersion = 2
        return Response.json(commandResponse({ caseId: 'case-virtual-1', draftVersion }))
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))
    const user = userEvent.setup()


    render(<WebApp />)

    await openRoleWorkspaceTab(user, '检验检查')
    const select = async (name: RegExp) => user.click(within(screen.getByRole('region', { name: '申请列表' })).getByRole('button', { name }))
    return { effects, select, user }
  }

  it('shows laboratory request statuses and retries only supported result generation', async () => {
    const { select, user } = await renderLaboratoryRequestCorrections()
    const list = screen.getByRole('region', { name: '申请列表' })
    for (const label of ['已开具', '已受理', '执行中', '已报告', '已取消']) {
      expect(within(list).getByRole('button', { name: new RegExp(` ${label}$`) })).toBeTruthy()
    }
    expect(within(list).getByText('医生已阅')).toBeTruthy()
    expect(within(list).getAllByText('结果生成失败')).toHaveLength(2)
    await select(/血常规 结果生成失败/)
    expect(screen.getByText('该病例缺少此检验的合成结果底账，无法生成结果。')).toBeTruthy()
    expect(within(list).queryByRole('button', { name: '重试申请：血常规' })).toBeNull()
    expect(within(list).queryAllByRole('checkbox')).toHaveLength(0)
    await select(/C 反应蛋白 结果生成失败/)
    expect(screen.getByText('生成结果未通过校验，请重试。')).toBeTruthy()
    await user.click(within(list).getByRole('button', { name: '重试申请：C 反应蛋白' }))
    await user.click(within(screen.getByRole('dialog', { name: '集中重试申请核对' })).getByRole('button', { name: '确认重试申请' }))
    await waitFor(() => expect(screen.getByRole('region', { name: '重试申请逐项结果' }).textContent).toContain('成功 1/1'))
    await waitFor(() => expect(screen.queryByText('生成结果未通过校验，请重试。')).toBeNull())
    expect(screen.queryByRole('button', { name: /重试结果生成/ })).toBeNull()
    expect(screen.getByText('等待检验结果')).toBeTruthy()
  })

  it('acknowledges a laboratory report automatically when viewed and preserves superseded report history', async () => {
    const { select, user } = await renderLaboratoryRequestCorrections()
    await select(/血常规 已报告/)
    expect(screen.getByText('白细胞计数升高，其余血常规指标在参考范围内。')).toBeTruthy()
    const wbcRow = screen.getByRole('row', { name: /白细胞计数/ })
    expect(within(wbcRow).getByRole('cell', { name: '11.2' })).toBeTruthy()
    expect(within(wbcRow).getByRole('cell', { name: '10^9/L' })).toBeTruthy()
    expect(screen.getByRole('cell', { name: '3.5-9.5 x10^9/L' })).toBeTruthy()
    expect(screen.getByText('偏高')).toBeTruthy()
    expect(screen.getByText('正常')).toBeTruthy()
    expect(screen.queryByText('复核后 C 反应蛋白正常。')).toBeNull()
    expect(screen.queryByRole('button', { name: '连续阅读报告' })).toBeNull()
    await waitFor(() => expect(screen.getByRole('button', { name: /血常规 医生已阅/ })).toBeTruthy())
    await select(/C 反应蛋白 医生已阅/)
    expect(screen.getByText('第 2 版（当前）')).toBeTruthy()
    expect(screen.getByText('复核后 C 反应蛋白正常。')).toBeTruthy()
    expect(screen.queryByRole('cell', { name: /12 mg\/L/ })).toBeNull()
    await user.click(screen.getByText('历史版本'))
    expect(screen.getByText('第 1 版（已替代）')).toBeTruthy()
    expect(screen.getByText('C 反应蛋白升高。')).toBeTruthy()
  })

  it('recovers a laboratory cancellation conflict after switching patients', async () => {
    const { effects, select, user } = await renderLaboratoryRequestCorrections()
    await select(/C 反应蛋白 已开具/)
    await user.click(screen.getAllByRole('button', { name: '取消申请：C 反应蛋白' })[0]!)
    const cancelDialog = await screen.findByRole('dialog', { name: '集中取消申请核对' })
    expect(effects.cancellations).toBe(0)
    expect(within(cancelDialog).getByText('C 反应蛋白')).toBeTruthy()
    expect(within(cancelDialog).getByText(/取消原因：不再需要/)).toBeTruthy()
    await user.click(within(cancelDialog).getByRole('button', { name: '确认取消申请' }))
    const result = await screen.findByRole('region', { name: '取消申请逐项结果' })
    expect(await within(result).findByText('C 反应蛋白：申请已变化，请重新核对')).toBeTruthy()
    expect(screen.queryByText(/The laboratory request cannot be cancelled/)).toBeNull()
    expect(effects.cancellations).toBe(1)
    await user.click(screen.getByRole('button', { name: '选择病例 合成候选患者周远' }))
    await openRoleWorkspaceTab(user, '检验检查')
    expect(await screen.findByRole('button', { name: '添加检验' })).toBeTruthy()
    expect(screen.queryByText('尚未选择检验项目')).toBeNull()
    expect(screen.queryByRole('region', { name: '取消申请逐项结果' })).toBeNull()
    expect(screen.queryByRole('button', { name: '集中取消申请' })).toBeNull()
    expect(within(screen.getByRole('tabpanel', { name: '检验 0' })).queryByText('暂无已开具申请，可取消或重试的申请将在这里显示。')).toBeNull()
    await user.click(screen.getByRole('button', { name: '选择病例 合成候选患者林晓' }))
    await openRoleWorkspaceTab(user, '检验检查')
    await select(/C 反应蛋白 已开具/)
    await user.click(screen.getByRole('button', { name: '集中取消申请' }))
    const retryCancelDialog = await screen.findByRole('dialog', { name: '集中取消申请核对' })
    expect(effects.cancellations).toBe(1)
    await user.click(within(retryCancelDialog).getByRole('button', { name: '确认取消申请' }))
    await waitFor(() => expect(screen.getByRole('region', { name: '取消申请逐项结果' }).textContent).toContain('成功 1/1'))
    expect(effects.cancellations).toBe(2)
    expect(within(screen.getByRole('region', { name: '申请列表' })).queryByRole('button', { name: / 已开具$/ })).toBeNull()
  }, 15_000)
  it('deletes a laboratory draft after confirmation and clears its notice for another patient', async () => {
    const { effects, user } = await renderLaboratoryRequestCorrections()
    await user.click(await screen.findByRole('button', { name: '清空待开清单' }))
    const deleteDialog = await screen.findByRole('alertdialog', { name: '丢弃全部手动待开检验？' })
    expect(effects.draftDeletions).toBe(0)
    await user.click(within(deleteDialog).getByRole('button', { name: '确认清空' }))
    await waitFor(() => expect(effects.draftDeletions).toBe(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(screen.queryByText('草稿已自动保存')).toBeNull())
    expect(await screen.findByRole('button', { name: '添加检验' })).toBeTruthy()
    expect(screen.queryByText('尚未选择检验项目')).toBeNull()
    await user.click(screen.getByRole('button', { name: '选择病例 合成候选患者周远' }))
    await openRoleWorkspaceTab(user, '检验检查')
    expect(await screen.findByRole('button', { name: '添加检验' })).toBeTruthy()
    expect(screen.queryByText('尚未选择检验项目')).toBeNull()
    expect(screen.queryByText('检验草稿已删除')).toBeNull()
  }, 15_000)

  it('keeps polling an in-progress laboratory request until its report arrives', async () => {
    window.history.replaceState(null, '', '/consultation')
    const polling = stubLaboratoryReportPolling(true)
    render(<WebApp />)

    await openRoleWorkspaceTab(userEvent.setup(), '检验检查')
    expect(await screen.findByText('等待检验结果')).toBeTruthy()
    polling.makeReportReady()
    await waitFor(() => {
      expect(screen.getByText('C 反应蛋白升高。')).toBeTruthy()
    }, { timeout: 3_000 })
    const referenceRangeCell = screen.getByRole('cell', { name: '0-8 mg/L' })
    expect(referenceRangeCell.textContent).toBe('0-8 mg/L')
    expect(screen.queryByText('等待检验结果')).toBeNull()
    expect(polling.detailRequestCount()).toBeGreaterThanOrEqual(2)
  })

  it('does not poll an in-progress request when Scenario reporting is unsupported', async () => {
    window.history.replaceState(null, '', '/consultation')
    const polling = stubLaboratoryReportPolling(false)
    render(<WebApp />)

    await openRoleWorkspaceTab(userEvent.setup(), '检验检查')
    expect(await screen.findByText('等待检验结果')).toBeTruthy()
    const initialDetailRequests = polling.detailRequestCount()
    await act(async () => new Promise(resolve => setTimeout(resolve, 1_700)))

    expect(polling.detailRequestCount()).toBe(initialDetailRequests)
  })

  it('starts the first visit, saves a CAS draft, and issues the laboratory order', async () => {
    window.history.replaceState(null, '', '/consultation')
    let status: 'awaiting-doctor' | 'awaiting-lab-payment' | 'first-visit' = 'awaiting-doctor'
    let draftVersion = 0
    let draftSaves = 0
    const patient = {
      birthDate: '1990-05-10',
      gender: 'male',
      id: 'patient-1',
      identifier: 'CM-SYN-001',
      name: '合成患者周明',
      synthetic: true,
      versionId: '1',
    }
    const visitVersions = () => status === 'awaiting-doctor'
      ? { encounterVersion: '2', taskVersion: '1' }
      : { encounterVersion: '3', taskVersion: '2' }
    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/auth/context') return Response.json(doctorSession)
      if (url.pathname === '/api/his/v1/catalogs/clinical') {
        return Response.json({
          laboratory: [{
            allowedIndicationCodes: ['fever'],
            contraindicatedAllergyCodes: [],
            id: 'lab-fever-panel',
            nameEn: 'Fever laboratory panel',
            nameZh: '发热检验组合',
            priceFen: 6800,
            version: 1,
          }],
          medications: [],
          prescriptionConclusionSupported: true,
        })
      }
      if (url.pathname === '/api/his/v1/doctor/queue') {
        if (status === 'awaiting-lab-payment') {
          return Response.json({ items: [], ...pagination(0) })
        }
        return Response.json({
          items: [{
            registrationNumber: null,
            caseId: 'case-1',
            encounterId: 'encounter-1',
            ...visitVersions(),
            patient,
            presentation: doctorPresentation,
            status,
            taskId: 'task-doctor-1',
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
          ...(draftVersion === 0 ? {} : {
            drafts: {
              firstVisit: {
                assessment: '急性发热，待检验明确病原',
                historyOfPresentIllness: '两天前出现发热，伴咽痛。',
                version: draftVersion,
              },
            },
          }),
          encounter: {
            id: 'encounter-1',
            status: 'in-progress',
            versionId: visitVersions().encounterVersion,
          },
          patient,
          presentation: doctorPresentation,
          priorFacts: [],
          status,
          taskId: 'task-doctor-1',
          taskVersion: visitVersions().taskVersion,
          triage: doctorTriage,
        })
      }
      if (url.pathname === '/api/his/v1/encounters/encounter-1/actions/start-first-visit') {
        const body = JSON.parse(String(init?.body)) as { expectedVersions: Record<string, string> }
        expect(body.expectedVersions).toEqual({
          'Encounter/encounter-1': '2',
          'Task/task-doctor-1': '1',
        })
        status = 'first-visit'
        return Response.json(commandResponse({ encounterVersion: '3', status, taskVersion: '2' }))
      }
      if (url.pathname === '/api/his/v1/encounters/encounter-1/drafts/first-visit') {
        const body = JSON.parse(String(init?.body)) as {
          expectedVersions: Record<string, string>
          input: Record<string, unknown>
        }
        expect(init?.method).toBe('PUT')
        expect(body.expectedVersions).toEqual({ 'Encounter/encounter-1': '3' })
        expect(body.input).toEqual({
          assessment: '急性发热，待检验明确病原',
          expectedDraftVersion: draftVersion,
          historyOfPresentIllness: '两天前出现发热，伴咽痛。',
        })
        draftSaves += 1
        draftVersion += 1
        return Response.json(commandResponse({ draftVersion }))
      }
      if (url.pathname === '/api/his/v1/encounters/encounter-1/actions/issue-laboratory-order') {
        const body = JSON.parse(String(init?.body)) as {
          expectedVersions: Record<string, string>
          input: Record<string, unknown>
        }
        expect(body.expectedVersions).toEqual({
          'Encounter/encounter-1': '3',
          'Task/task-doctor-1': '2',
        })
        expect(body.input).toEqual({
          catalogItemId: 'lab-fever-panel',
          expectedDraftVersion: 1,
          indicationCode: 'fever',
        })
        status = 'awaiting-lab-payment'
        return Response.json(commandResponse({
          chargeItemId: 'charge-laboratory-1',
          encounterId: 'encounter-1',
          encounterVersion: '4',
          serviceRequestId: 'service-request-1',
          status,
          totalFen: 6800,
        }))
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)

    expect(await screen.findByText('门诊医生')).toBeTruthy()
    expect(await screen.findByRole('button', { name: '选择病例 合成患者周明' })).toBeTruthy()
    await screen.findByRole('region', { name: '病例详情' })
    // 生命体征是患者头部的一个事实标签。
    expect(within(await screen.findByRole('region', { name: '当前患者' })).getByText(/脉搏 102 · 呼吸 20 · 血压 118\/76 · 血氧 98%/)).toBeTruthy()
    await openRoleWorkspaceTab(user, '检验检查')
    expect(screen.queryByRole('combobox', { name: '检验项目' })).toBeNull()
    await user.click(screen.getByRole('button', { name: '开始首诊' }))
    expect((await screen.findByRole('combobox', { name: '检验项目' })).textContent).toContain('发热检验组合 · ¥68.00')
    expect(screen.getByRole('combobox', { name: '检验适应证' }).textContent).toContain('发热')

    await openRoleWorkspaceTab(user, '病历记录')
    const firstVisitForm = await screen.findByRole('form', { name: '首诊记录' })
    await user.type(within(firstVisitForm).getByLabelText('现病史'), '两天前出现发热，伴咽痛。')
    await user.type(within(firstVisitForm).getByLabelText('首诊评估'), '急性发热，待检验明确病原')
    await user.click(within(firstVisitForm).getByRole('button', { name: '保存首诊草稿' }))
    expect(await screen.findByText('草稿已保存')).toBeTruthy()
    expect(draftVersion).toBe(1)
    expect(draftSaves).toBe(1)

    await openRoleWorkspaceTab(user, '检验检查')
    await user.click(screen.getByRole('button', { name: '签发检验申请' }))
    expect(await screen.findByText('检验申请已签发')).toBeTruthy()
    expect(screen.getByText(/¥68\.00/)).toBeTruthy()
  })

  it.each([['laboratory', '检验费用'], ['imaging', '放射费用'], ['pathology', '病理会诊费用'], ['medication', '药品费用']] as const)('previews and confirms %s payment before moving the selected charge to paid', async (category, categoryLabel) => {
    let paid = false
    let paymentConfirmations = 0
    const patient = {
      birthDate: '1990-05-10',
      gender: 'male',
      id: 'patient-1',
      identifier: 'CM-SYN-001',
      name: '合成患者周明',
      synthetic: true,
      versionId: '1',
    }
    const queueItem = {
      accountId: 'account-1',
      amountFen: 6800,
      caseId: 'case-1',
      category,
      requestId: 'original-request-1', sourceReference: 'ServiceRequest/service-request-1',
      price: { id: 'synthetic-price', version: 1, priceFen: 6800, currency: 'CNY', unit: '项目', source: 'synthetic-outpatient-investigation-2026-10-26-v1', effectiveOn: '2026-08-24' },
      chargeItemId: 'charge-laboratory-1',
      chargeVersion: paid ? 2 : 1,
      descriptionEn: 'Fever laboratory panel',
      descriptionZh: '发热检验组合',
      encounterId: 'encounter-1',
      lines: [{
        descriptionEn: 'Fever laboratory panel',
        descriptionZh: '发热检验组合',
        quantity: 1,
        sourceReference: 'ServiceRequest/service-request-1',
        subtotalFen: 6800,
        unitPriceFen: 6800,
      }],
      patient,
      status: paid ? 'paid' : 'billable',
    }
    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/auth/context') return Response.json(cashierSession)
      if (url.pathname === '/api/his/v1/billing/cases/case-1') return Response.json({
        accountId: 'account-1', caseId: 'case-1', encounterId: 'encounter-1', patient,
        charges: [{ ...queueItem, paidFen: paid ? 6800 : 0, remainingFen: paid ? 0 : 6800 }],
        payments: [], paymentsPagination: pagination(0), totalFen: 6800, paidFen: paid ? 6800 : 0, remainingFen: paid ? 0 : 6800,
      })
      if (url.pathname === '/api/his/v1/billing/queue') {
        const requestedCategory = url.searchParams.get('category')
        const status = url.searchParams.get('status')
        const hasItem = requestedCategory === category && status === (paid ? 'paid' : 'pending')
        return Response.json({
          items: hasItem ? [queueItem] : [],
          ...pagination(hasItem ? 1 : 0),
        })
      }
      if (url.pathname === '/api/his/v1/payments/actions/preview') {
        const body = JSON.parse(String(init?.body)) as {
          expectedVersions: Record<string, string>
          input: Record<string, unknown>
        }
        expect(body.expectedVersions).toEqual({ 'ChargeItem/charge-laboratory-1': '1' })
        expect(body.input).toEqual({
          caseId: 'case-1',
          category,
          chargeItemId: 'charge-laboratory-1',
          simulatorRule: 'success',
        })
        return Response.json(commandResponse({
          allocations: [{ amountFen: 6800, chargeItemId: 'charge-laboratory-1' }],
          amountFen: 6800,
          channel: 'synthetic-payment',
          chargeItemId: 'charge-laboratory-1',
          chargeVersion: 1,
          commitToken: 'payment-preview-token-123456',
          expectedOutcome: 'success',
          expiresAt: '2026-08-24T09:05:00+08:00',
          previewId: 'payment-preview-1',
        }))
      }
      if (url.pathname === '/api/his/v1/payments/payment-preview-1/actions/confirm') {
        paymentConfirmations += 1
        const body = JSON.parse(String(init?.body)) as {
          expectedVersions: Record<string, string>
          input: Record<string, unknown>
        }
        expect(body.expectedVersions).toEqual({ 'ChargeItem/charge-laboratory-1': '1' })
        expect(body.input).toEqual({ commitToken: 'payment-preview-token-123456' })
        if (paymentConfirmations === 1) {
          return Response.json({
            error: {
              code: 'WORKFLOW_CONFLICT',
              message: 'Synthetic payment confirmation failed',
            },
          }, { status: 409 })
        }
        paid = true
        return Response.json(commandResponse({
          amountFen: 6800,
          outcome: 'success',
          paymentId: 'payment-1',
          ...(category === 'imaging' || category === 'pathology' ? { status: 'first-visit', remainingFen: 0 } : { status: 'awaiting-lis' }),
        }))
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)

    await user.click(await screen.findByRole('tab', { name: '待缴' }))
    await user.click(screen.getByRole('combobox', { name: '费用类别' }))
    for (const label of ['检验费用', '药品费用', '放射费用', '病理会诊费用']) expect(await screen.findByRole('option', { name: label })).toBeTruthy()
    await user.click(await screen.findByRole('option', { name: categoryLabel }))
    await user.click(screen.getByRole('tab', { name: '待缴' }))
    expect(screen.getByRole('tab', { name: '待缴' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: '已缴' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: '结果未知' })).toBeTruthy()
    expect(await screen.findByRole('listitem', { name: '选择费用 合成患者周明' })).toBeTruthy()
    expect(screen.queryByText('申请：original-request-1')).toBeNull()
    expect(screen.getByText('本院门诊价格：¥68.00 / 项目 · 数量 1')).toBeTruthy()
    expect(screen.getByRole('combobox', { name: '支付处理结果' }).textContent).toContain('成功')

    await user.click(screen.getByRole('button', { name: '预览支付' }))
    expect(await screen.findByRole('heading', { name: '支付预览' })).toBeTruthy()
    expect(screen.getByText('预计成功')).toBeTruthy()
    expect(screen.getByText('合成支付')).toBeTruthy()
    expect(screen.getByRole('heading', { name: '金额分配' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '确认支付' }))
    expect(paymentConfirmations).toBe(0)
    expect(await screen.findByRole('region', { name: '确认支付' })).toBeTruthy()
    expect(screen.getByRole('region', { name: '确认支付' }).textContent).toContain('¥68.00')
    await user.click(screen.getByRole('button', { name: '提交支付' }))

    expect(await screen.findByText('当前业务状态或前置条件不满足，请核对病例信息后重试。')).toBeTruthy()
    expect(screen.getByRole('region', { name: '确认支付' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '提交支付' }))
    expect(await screen.findByText('支付成功')).toBeTruthy()
    expect(screen.queryByRole('region', { name: '确认支付' })).toBeNull()
    expect(paymentConfirmations).toBe(2)
    await user.click(screen.getByRole('tab', { name: '已缴' }))
    expect(await screen.findByRole('listitem', { name: '选择费用 合成患者周明' })).toBeTruthy()
  })

  it('labels a declined payment and keeps it available for an explicit retry', async () => {
    let declined = false
    const patient = {
      birthDate: '1990-05-10',
      gender: 'male',
      id: 'patient-1',
      identifier: 'CM-SYN-001',
      name: '合成患者周明',
      synthetic: true,
      versionId: '1',
    }
    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/auth/context') return Response.json(cashierSession)
      if (url.pathname === '/api/his/v1/billing/queue') {
        const category = url.searchParams.get('category')
        const status = url.searchParams.get('status')
        const hasItem = category === 'laboratory' && status === (declined ? 'declined' : 'pending')
        return Response.json({
          items: hasItem ? [{
            accountId: 'account-1',
            amountFen: 6800,
            caseId: 'case-1',
            category: 'laboratory',
            chargeItemId: 'charge-laboratory-1',
            chargeVersion: declined ? 2 : 1,
            descriptionEn: 'Fever laboratory panel',
            descriptionZh: '发热检验组合',
            encounterId: 'encounter-1',
            lines: [{
              descriptionEn: 'Fever laboratory panel',
              descriptionZh: '发热检验组合',
              quantity: 1,
              sourceReference: 'ServiceRequest/service-request-1',
              subtotalFen: 6800,
              unitPriceFen: 6800,
            }],
            patient,
            status: declined ? 'declined' : 'billable',
          }] : [],
          ...pagination(hasItem ? 1 : 0),
        })
      }
      if (url.pathname === '/api/his/v1/payments/actions/preview') {
        const body = JSON.parse(String(init?.body)) as { input: { simulatorRule: string } }
        expect(body.input.simulatorRule).toBe('decline')
        return Response.json(commandResponse({
          allocations: [{ amountFen: 6800, chargeItemId: 'charge-laboratory-1' }],
          amountFen: 6800,
          channel: 'synthetic-payment',
          chargeItemId: 'charge-laboratory-1',
          chargeVersion: 1,
          commitToken: 'payment-preview-token-123456',
          expectedOutcome: 'declined',
          expiresAt: '2026-08-24T09:05:00+08:00',
          previewId: 'payment-preview-declined',
        }))
      }
      if (url.pathname === '/api/his/v1/payments/payment-preview-declined/actions/confirm') {
        declined = true
        return Response.json(commandResponse({
          amountFen: 6800,
          outcome: 'declined',
          paymentId: 'payment-declined-1',
          status: 'awaiting-lab-payment',
        }))
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)

    await waitFor(() => expect(window.location.pathname).toBe('/billing'))
    await user.click(await screen.findByRole('combobox', { name: '费用类别' }))
    await user.click(await screen.findByRole('option', { name: '检验费用' }))
    await user.click(screen.getByRole('tab', { name: '待缴' }))
    await user.click(await screen.findByRole('combobox', { name: '支付处理结果' }))
    await user.click(await screen.findByRole('option', { name: '拒绝' }))
    await user.click(screen.getByRole('button', { name: '预览支付' }))
    expect(await screen.findByText('预计拒绝')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '确认支付' }))
    await user.click(await screen.findByRole('button', { name: '提交支付' }))

    expect(await screen.findByText('支付被拒绝')).toBeTruthy()
    await user.click(screen.getByRole('tab', { name: '已拒绝' }))
    expect(await screen.findByRole('listitem', { name: '选择费用 合成患者周明' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '预览支付' })).toBeTruthy()
  })

  it('reviews the LIS report and saves versioned revisit clinical drafts', async () => {
    window.history.replaceState(null, '', '/consultation')
    let status: 'awaiting-revisit' | 'revisit-draft' = 'awaiting-revisit'
    let draftSaved = false
    let holdRevisitRead = true
    let releaseRevisitRead!: () => void
    const revisitRead = new Promise<void>(resolve => { releaseRevisitRead = resolve })
    let markWaitingQueueDrained!: () => void
    const waitingQueueDrained = new Promise<void>(resolve => { markWaitingQueueDrained = resolve })
    const patient = {
      birthDate: '1990-05-10',
      gender: 'male',
      id: 'patient-1',
      identifier: 'CM-SYN-001',
      name: '合成患者周明',
      synthetic: true,
      versionId: '1',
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
        const visible = url.searchParams.get('view') === 'waiting' ? status === 'awaiting-revisit'
          : url.searchParams.get('view') === 'active' ? status === 'revisit-draft' : true
        if (url.searchParams.get('view') === 'waiting' && status === 'revisit-draft') markWaitingQueueDrained()
        return Response.json({
          items: visible ? [{
            registrationNumber: null,
            caseId: 'case-1',
            diagnosticReportId: 'diagnostic-report-1',
            encounterId: 'encounter-1',
            encounterVersion: status === 'awaiting-revisit' ? '5' : '6',
            patient,
            presentation: doctorPresentation,
            status,
            taskId: 'task-doctor-1',
            taskVersion: status === 'awaiting-revisit' ? '1' : '2',
            triage: doctorTriage,
          }] : [],
          ...pagination(visible ? 1 : 0),
        })
      }
      if (url.pathname === '/api/his/v1/doctor/cases/case-1') {
        if (holdRevisitRead && status === 'revisit-draft') {
          holdRevisitRead = false
          await revisitRead
        }
        return Response.json({
          registrationNumber: null,
          allergies: [{
            code: 'OSELTAMIVIR',
            display: '磷酸奥司他韦过敏',
          }],
          caseId: 'case-1',
          ...(draftSaved ? {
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
          } : {}),
          encounter: {
            id: 'encounter-1',
            status: 'in-progress',
            versionId: status === 'awaiting-revisit' ? '5' : '6',
          },
          patient,
          presentation: doctorPresentation,
          priorFacts: [],
          report: {
            id: 'diagnostic-report-1',
            results: [{
              code: '80382-5',
              interpretation: 'POS',
              value: true,
            }, {
              code: '6690-2',
              interpretation: 'H',
              referenceRange: '3.5–9.5',
              unit: '×10⁹/L',
              value: 6.8,
            }, {
              code: '789-8',
              interpretation: 'N',
              value: 4.7,
            }, {
              code: '718-7',
              value: 138,
            }],
            status: 'final',
          },
          status,
          taskId: 'task-doctor-1',
          taskVersion: status === 'awaiting-revisit' ? '1' : '2',
          triage: doctorTriage,
        })
      }
      if (url.pathname === '/api/his/v1/encounters/encounter-1/actions/start-revisit') {
        const body = JSON.parse(String(init?.body)) as { expectedVersions: Record<string, string> }
        expect(body.expectedVersions).toEqual({
          'Encounter/encounter-1': '5',
          'Task/task-doctor-1': '1',
        })
        status = 'revisit-draft'
        return Response.json(commandResponse({ encounterVersion: '6', status, taskVersion: '2' }))
      }
      if (url.pathname === '/api/his/v1/encounters/encounter-1/drafts/revisit') {
        const body = JSON.parse(String(init?.body)) as {
          expectedVersions: Record<string, string>
          input: Record<string, unknown>
        }
        expect(init?.method).toBe('PUT')
        expect(body.expectedVersions).toEqual({ 'Encounter/encounter-1': '6' })
        expect(body.input).toEqual({
          diagnosis: { code: 'J10.1', display: '甲型流感' },
          document: {
            assessment: '甲型流感，生命体征稳定。',
            plan: '口服抗病毒药物，对症处理，必要时复诊。',
          },
          expectedVersions: { documentDraft: 0, prescription: 0, revisitDraft: 0 },
          medications: [{
            catalogItemId: 'medication-oseltamivir',
            doseText: '75 mg',
            frequencyCode: 'BID',
            quantity: 10,
            routeCode: 'PO',
          }],
        })
        draftSaved = true
        return Response.json(commandResponse({
          conditionId: 'condition-1',
          documentDraftVersion: 1,
          medicationRequestIds: ['medication-request-1'],
          prescriptionId: 'prescription-1',
          prescriptionNumber: 'CM-RX-20260824-0001',
          prescriptionVersion: 1,
          revisitDraftVersion: 1,
        }))
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)

    await user.click(await screen.findByRole('tab', { name: '待诊' }))
    await openRoleWorkspaceTab(user, '检验检查')
    expect(await screen.findByText('甲型流感抗原')).toBeTruthy()
    expect(screen.getAllByText('阳性')).toHaveLength(2)
    expect(screen.getByText(/6\.8.*×10⁹\/L/)).toBeTruthy()
    expect(screen.getByText(/磷酸奥司他韦过敏/)).toBeTruthy()
    expect(screen.queryByRole('complementary', { name: '病例上下文' })).toBeNull()
    await openRoleWorkspaceTab(user, '病历记录')
    await user.click(screen.getByRole('button', { name: '开始复诊' }))
    await act(async () => { await waitingQueueDrained; releaseRevisitRead() })
    await waitFor(() => expect(screen.getByRole('tab', { name: '在诊' }).getAttribute('aria-selected')).toBe('true'))
    await openRoleWorkspaceTab(user, '处方')
    expect(screen.queryByRole('combobox', { name: '药品' })).toBeNull()
    await user.click(screen.getByRole('button', { name: '添加药品' }))
    const medicationSelect = await screen.findByRole('combobox', { name: '药品' })
    expect(medicationSelect.textContent).not.toContain('磷酸奥司他韦胶囊')
    await user.click(medicationSelect)
    await user.click(await screen.findByRole('option', { name: '磷酸奥司他韦胶囊' }))
    expect(screen.getByRole('combobox', { name: '剂量' }).textContent).toContain('75 mg')
    expect(screen.getByRole('combobox', { name: '频次' }).textContent).toContain('每日两次')

    await user.type(await screen.findByLabelText('诊断编码'), 'J10.1')
    await user.type(screen.getByLabelText('诊断名称'), '甲型流感')
    await user.type(screen.getByLabelText('复诊评估'), '甲型流感，生命体征稳定。')
    await user.type(screen.getByLabelText('诊疗计划'), '口服抗病毒药物，对症处理，必要时复诊。')
    await user.clear(screen.getByLabelText('数量'))
    await user.type(screen.getByLabelText('数量'), '10')
    await user.click(screen.getByRole('button', { name: '保存复诊草稿' }))

    expect(await screen.findByText('复诊草稿已保存')).toBeTruthy()
    expect(screen.getByText('CM-RX-20260824-0001')).toBeTruthy()
  })

  it('reflects local manual drafts and disease-pack pending rows in both laboratory and examination category tab badges', async () => {
    window.history.replaceState(null, '', '/consultation')
    const patient = {
      id: 'patient-inv-badge', identifier: 'CM-SYN-BADGE', name: '合成角标患者',
      birthDate: '1965-04-12', gender: 'male', synthetic: true, versionId: '1',
    }
    const examService = {
      id: 'exam-ecg-12', code: 'EXAM-ECG-12', name: '常规十二导联心电图',
      bodySite: '心脏', method: '十二导联体表心电图', applicability: '胸痛首诊排查',
      department: '功能检查科', version: 1, outpatientBilling: syntheticOutpatientPrice,
    }
    const ruleOutCard = {
      basedOnFactVersions: [],
      blockingTier: 'none',
      cardId: 'encounter-open:rule-out:coronary-cad:acute-chest-pain',
      category: 'rule-out-checklist',
      deliveryMode: 'display',
      detail: '排查急性心梗',
      indicator: 'warning',
      knowledgeSnapshotVersion: '1',
      knowledgeStatus: 'published',
      packId: 'coronary-cad',
      packVersion: '1',
      ruleOutItems: [
        {
          allowedIndicationCodes: ['clinical-evaluation'],
          catalogItemId: 'lab-trop-pack',
          catalogItemKind: 'laboratory',
          id: 'troponin',
          itemCodes: ['lab-trop-pack'],
          labelZh: '高敏心肌肌钙蛋白 I',
          purposeZh: '排查心肌损伤',
          reviewedService: { id: 'lab-trop-pack', outpatientBilling: syntheticOutpatientPrice, version: 1 },
          status: 'not-ordered',
        },
        {
          catalogItemId: examService.id,
          catalogItemKind: 'examination',
          id: 'ecg-12-lead',
          itemCodes: [examService.id],
          labelZh: '12 导联心电图',
          purposeZh: '排查心梗',
          reviewedService: { id: examService.id, outpatientBilling: syntheticOutpatientPrice, version: 1 },
          status: 'not-ordered',
        },
      ],
      source: { label: '冠心病与冠脉介入专病包 · 鉴别排查清单' },
      summary: '急性胸痛高危病因排查清单',
      timing: 'encounter-open',
    }
    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      const path = url.pathname
      if (path === '/api/auth/context') return Response.json(doctorSession)
      if (path.endsWith('/catalogs/clinical')) return Response.json({ laboratory: [], medications: [], prescriptionConclusionSupported: true })
      if (path.endsWith('/doctor/queue')) return Response.json({
        items: [{ registrationNumber: null, caseId: 'case-inv-badge', encounterId: 'encounter-inv-badge', encounterVersion: '1',
          patient, presentation: doctorPresentation, status: 'first-visit', taskId: 'task-inv-badge', taskVersion: '1' }],
        ...pagination(1),
      })
      if (path.endsWith('/cases/case-inv-badge')) return Response.json({
        registrationNumber: null,
        allergies: [], caseId: 'case-inv-badge', consultation: { turns: [], version: 1 },
        encounter: { id: 'encounter-inv-badge', status: 'in-progress', versionId: '1' },
        laboratoryRequests: { draftVersion: 0, reportingSupported: true, requests: [] },
        imagingRequests: { draftVersion: 0, requests: [] },
        pathologyRequests: { draftVersion: 0, requests: [] },
        examinationRequests: { draftVersion: 0, requests: [] },
        patient, presentation: doctorPresentation, priorFacts: [], status: 'first-visit', taskId: 'task-inv-badge', taskVersion: '1',
      })
      if (path.endsWith('/disease-packs')) return Response.json({
        evaluatedAt: '2026-08-24T09:00:00+08:00',
        packs: [{
          activationReason: 'trigger-matched', activationStatus: 'active', allowedTools: [], currentStageId: null,
          forbiddenActions: [], localizations: {}, manualOverride: null, manualOverrideVersion: 0,
          matchedInapplicableIds: [], matchedInapplicables: [], matchedTriggerIds: [], matchedTriggers: [],
          packId: 'coronary-cad', packType: 'full', readinessTasks: [], recognitionCard: null, specialty: 'cardiology',
          stages: [], status: 'active', titleEn: 'CAD', titleZh: '冠心病与冠脉介入专病包', version: '1',
        }],
        subjectId: 'case-inv-badge', subjectKind: 'outpatient',
      })
      if (path.endsWith('/clinical-prompts')) return Response.json({
        blockedAuditCount: 0,
        cards: url.searchParams.get('timing') === 'encounter-open' ? [ruleOutCard] : [],
        evaluatedAt: '2026-08-24T09:00:00+08:00',
        historicalReplay: null,
        llmInvocationCount: 0,
        sideBySideGroups: [],
        subjectId: 'case-inv-badge',
        subjectKind: 'outpatient',
      })
      if (path.endsWith('/reference-catalogs/laboratory')) return Response.json(laboratoryTestCatalog)
      if (path.endsWith('/imaging-services')) return Response.json({ items: [] })
      if (path.endsWith('/pathology-services')) return Response.json({ items: [] })
      if (path.endsWith('/examination-services')) return Response.json({ items: [{ available: true, service: examService }] })
      if (path.endsWith('/completion')) return Response.json(completionPreview('encounter-inv-badge'))
      throw new Error(`Unexpected request: ${path}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)
    await openRoleWorkspaceTab(user, '检验检查')
    const categories = screen.getByRole('tablist', { name: '检查分类' })
    const labTab = within(categories).getByRole('tab', { name: '检验 0' })
    const examTab = within(categories).getByRole('tab', { name: '功能检查 0' })
    // Disease-pack rule-out items for laboratory and examination are counted immediately (not stuck at 0)
    await waitFor(() => {
      expect(labTab.textContent).toContain('待开 1 · 已开 0')
      expect(examTab.textContent).toContain('待开 1 · 已开 0')
    })
    // Adding a local manual laboratory draft increments the laboratory pending badge to 2
    await user.click(screen.getByRole('button', { name: '添加检验' }))
    const composer = within(await screen.findByRole('dialog'))
    await user.click(await composer.findByRole('button', { name: /血常规/ }))
    await user.click(composer.getByRole('button', { name: '加入检验' }))
    await user.click(composer.getByRole('button', { name: '关闭' }))
    await waitFor(() => expect(labTab.textContent).toContain('待开 2 · 已开 0'))
  })

})
