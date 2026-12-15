// @vitest-environment jsdom

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import {
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { WebApp } from './web-app.tsx'
import userEvent from '@testing-library/user-event'
import {
  forbiddenChineseClinicalUiTerms,
  forbiddenEnglishClinicalUiTerms,
  registrarSession,
  triageNurseSession,
  commandResponse,
  pagination,
  documentQualityFetch,
  stubScenarioDataWorkspace,
  stubEmptyRegistrarWorkspace,
  openRoleWorkspaceTab,
  registerRoleWorkspaceDomHooks,
  waitForRoleWorkspace,
} from './role-workspaces.fixture.ts'

async function renderScenarioWorkspace() {
  render(<WebApp />)
  await waitForRoleWorkspace()
}

describe('role workspaces: patient library, registrar, and triage', { timeout: 15_000 }, () => {
  registerRoleWorkspaceDomHooks()

  it('shows only synthetic data and confirms the selected reset scope', async () => {
    const resets: boolean[] = []
    stubScenarioDataWorkspace({ profileAvailable: true, onReset: clear => resets.push(clear) })
    const user = userEvent.setup()
    await renderScenarioWorkspace()
    await openRoleWorkspaceTab(user, '演示准备')
    expect(await screen.findByRole('heading', { name: '运行状态与系统管理' })).toBeTruthy()
    expect(screen.queryByRole('link', { name: '工作台总览' })).toBeNull()
    expect(screen.queryByRole('button', { name: '载入标准数据' })).toBeNull()
    expect(screen.queryByRole('heading', { name: '检验服务配置' })).toBeNull()
    // 管理员首页已降噪：虚拟时钟、PCI 准备与底层轮次重置下沉至二级「数据与环境管理」页
    await openRoleWorkspaceTab(user, '数据与环境管理')
    expect(await screen.findByRole('heading', { name: '仿真管理' })).toBeTruthy()
    await waitFor(() => expect(window.location.pathname).toBe('/scenario-data'))
    const reset = screen.getByRole('button', { name: '重置数据' })
    await waitFor(() => expect(reset.hasAttribute('disabled')).toBe(false))
    fireEvent.keyDown(document, { key: 'Tab' })
    reset.focus()
    expect(await screen.findByRole('tooltip')).toBeTruthy()
    await user.hover(reset)
    await user.click(reset)
    const dialog = await screen.findByRole('alertdialog', { name: '确认重置数据' })
    expect(resets).toEqual([])
    expect(within(dialog).getByRole('checkbox', { name: '同时清空合成患者库' }).getAttribute('aria-checked')).toBe('false')
    await user.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(resets).toEqual([])
    await user.click(reset)
    const confirmation = await screen.findByRole('alertdialog', { name: '确认重置数据' })
    await user.click(within(confirmation).getByRole('checkbox', { name: '同时清空合成患者库' }))
    expect(within(confirmation).getByText(/来源病史、患者档案和本次病例真值/)).toBeTruthy()
    await user.click(within(confirmation).getByRole('button', { name: '确认重置' }))
    await waitFor(() => expect(resets).toEqual([true]))
    await openRoleWorkspaceTab(user, '患者库')
    expect(await screen.findAllByText('还没有合成患者')).toHaveLength(2)
  })

  it('does not expose synthetic data management to a non-administrator role', async () => {
    window.history.replaceState(null, '', '/scenario-data')
    stubEmptyRegistrarWorkspace()

    render(<WebApp />)
    await waitForRoleWorkspace()

    expect(await screen.findByText('今日暂无挂号记录；可以先办理挂号，或切换全部查看历史。')).toBeTruthy()
    expect(screen.queryByRole('link', { name: '模拟数据' })).toBeNull()
    expect(screen.queryByRole('heading', { name: '模拟数据' })).toBeNull()
  })

  it('keeps profiles usable while exposing untranslated clinical displays for review', async () => {
    window.history.replaceState(null, '', '/scenario-data')
    stubScenarioDataWorkspace({ profileAvailable: true, translationWarning: true })
    const user = userEvent.setup()
    await renderScenarioWorkspace()
    await openRoleWorkspaceTab(user, '患者库')

    expect(await screen.findByText('翻译待确认 1')).toBeTruthy()
    expect(screen.queryByText('患者生成失败')).toBeNull()
    await user.click(screen.getByText('数据来源'))
    expect(await screen.findByText('1 个临床名称保留英文')).toBeTruthy()
    expect(screen.getByText('Untranslated display')).toBeTruthy()
    expect(screen.getByText(/Observation\/observation-1.*code\.coding\[0\]/)).toBeTruthy()
  })

  it('edits a persistent profile and keeps its visible source history', async () => {
    window.history.replaceState(null, '', '/scenario-data')
    stubScenarioDataWorkspace({ profileAvailable: true })
    const user = userEvent.setup()

    await renderScenarioWorkspace()
    await openRoleWorkspaceTab(userEvent.setup(), '患者库')

    expect(await screen.findByText('CMSYN000001')).toBeTruthy()
    expect(screen.queryByRole('heading', { name: '纵向健康记录' })).toBeNull()
    await user.click(await screen.findByRole('button', { name: '编辑档案' }))
    const editSheet = await screen.findByRole('dialog', { name: '编辑档案' })
    const name = within(editSheet).getByRole('textbox', { name: '展示姓名' })
    await user.clear(name)
    await user.type(name, '合成患者新姓名')
    await user.click(within(editSheet).getByRole('button', { name: '保存档案' }))
    expect((await screen.findAllByText('合成患者新姓名')).length).toBeGreaterThan(0)

    await user.click(await screen.findByRole('button', { name: /2026-07-01.*2 条记录/ }))
    await user.click(await screen.findByRole('button', { name: /发热.*Condition/ }))
    expect(await screen.findByText(/prior-condition/)).toBeTruthy()
    expect(document.body.textContent).not.toContain('index-condition')
  })

  it('loads administrator case truth only when expanded and collapses it for another patient', async () => {
    window.history.replaceState(null, '', '/scenario-data')
    let reads = 0
    stubScenarioDataWorkspace({ profileAvailable: true, secondProfileAvailable: true, onTruthRead: () => { reads += 1 } })
    const user = userEvent.setup()
    await renderScenarioWorkspace()
    await openRoleWorkspaceTab(userEvent.setup(), '患者库')

    const toggle = await screen.findByText('本次病例真值')
    expect(toggle.closest('details')?.open).toBe(false)
    expect(reads).toBe(0)
    expect(screen.queryByText('本次合成疾病')).toBeNull()
    await user.click(toggle)
    expect(await screen.findByRole('heading', { name: '本次合成疾病' })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: '关联的既往疾病' })).toBeNull()
    expect(screen.getByText('关联的既往疾病').closest('details')?.open).toBe(false)
    expect(reads).toBe(1)
    const related = screen.getByText('本次收缩压')
    await user.click(related)
    expect(await screen.findByText('162 mmHg')).toBeTruthy()
    await user.click(related)
    expect(screen.queryByText('162 mmHg')).toBeNull()
    expect(toggle.closest('details')?.open).toBe(true)
    const raw = screen.getAllByText('原始 JSON')[0]!
    await user.click(raw)
    await user.click(raw)
    expect(toggle.closest('details')?.open).toBe(true)
    await user.click(toggle)
    expect(screen.queryByText('本次合成疾病')).toBeNull()
    await user.click(screen.getByRole('button', { name: /第二位合成患者.*CMSYN000002/ }))
    expect(await screen.findByRole('heading', { name: '第二位合成患者' })).toBeTruthy()
    expect(screen.getByText('本次病例真值').closest('details')?.open).toBe(false)
    expect(reads).toBe(1)
  })

  it('combines the patient brief, titled history and readable resource details', async () => {
    window.history.replaceState(null, '', '/scenario-data')
    stubScenarioDataWorkspace({ profileAvailable: true })
    const user = userEvent.setup()
    await renderScenarioWorkspace()
    await openRoleWorkspaceTab(userEvent.setup(), '患者库')

    expect(await screen.findByText('尚未生成患者档案')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '生成患者档案' })).toBeNull()
    expect(screen.queryByRole('tab', { name: '来源' })).toBeNull()
    const date = await screen.findByRole('button', { name: /2026-07-01.*发热.*体温.*2 条记录/ })
    await user.click(date)
    await user.click(screen.getByRole('button', { name: /发热.*Condition/ }))
    const detail = await screen.findByRole('region', { name: '历史记录详情' })
    expect(await within(detail).findByText('发热')).toBeTruthy()
    expect(within(detail).getByText('诊断')).toBeTruthy()
    expect(within(detail).getByText('原始 JSON').closest('details')?.open).toBe(false)
    expect(screen.getByText('数据来源').closest('details')?.open).toBe(false)
  })

  it('expands and collapses source history events by business date', async () => {
    window.history.replaceState(null, '', '/scenario-data')
    stubScenarioDataWorkspace({ profileAvailable: true })
    const user = userEvent.setup()

    await renderScenarioWorkspace()
    await openRoleWorkspaceTab(userEvent.setup(), '患者库')

    const dateColumn = await screen.findByRole('button', { name: /2026-07-01.*2 条记录/ })
    expect(dateColumn.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('button', { name: /发热.*Condition/ })).toBeNull()

    await user.click(dateColumn)
    expect(dateColumn.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByRole('button', { name: /发热.*Condition/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /体温.*Observation/ })).toBeTruthy()

    await user.click(screen.getByRole('button', { name: /发热.*Condition/ }))
    expect(await screen.findByText(/prior-condition/)).toBeTruthy()

    await user.click(dateColumn)
    expect(dateColumn.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('button', { name: /发热.*Condition/ })).toBeNull()
  })

  it('aligns the right-side resource detail with the selected history row', async () => {
    window.history.replaceState(null, '', '/scenario-data')
    stubScenarioDataWorkspace({ profileAvailable: true })
    const user = userEvent.setup()

    await renderScenarioWorkspace()
    await openRoleWorkspaceTab(userEvent.setup(), '患者库')

    await user.click(await screen.findByRole('button', { name: /2026-07-01.*2 条记录/ }))
    const historyList = screen.getByRole('group', { name: '来源历史' })
    const condition = screen.getByRole('button', { name: /发热.*Condition/ })
    const observation = screen.getByRole('button', { name: /体温.*Observation/ })
    vi.spyOn(historyList, 'getBoundingClientRect').mockReturnValue({ top: 100 } as DOMRect)
    vi.spyOn(condition, 'getBoundingClientRect').mockReturnValue({ top: 180 } as DOMRect)
    vi.spyOn(observation, 'getBoundingClientRect').mockReturnValue({ top: 236 } as DOMRect)

    await user.click(condition)
    const detail = await screen.findByRole('region', { name: '历史记录详情' })
    expect(detail.style.getPropertyValue('--source-history-detail-offset')).toBe('80px')

    await user.click(observation)
    expect(detail.style.getPropertyValue('--source-history-detail-offset')).toBe('136px')
  })

  it('starts another patient source history with every date collapsed', async () => {
    window.history.replaceState(null, '', '/scenario-data')
    stubScenarioDataWorkspace({ profileAvailable: true, secondProfileAvailable: true })
    const user = userEvent.setup()

    await renderScenarioWorkspace()
    await openRoleWorkspaceTab(userEvent.setup(), '患者库')

    const firstDateColumn = await screen.findByRole('button', { name: /2026-07-01.*2 条记录/ })
    await user.click(firstDateColumn)
    expect(firstDateColumn.getAttribute('aria-expanded')).toBe('true')

    await user.click(screen.getByRole('button', { name: /第二位合成患者/ }))
    expect(await screen.findByRole('heading', { name: '第二位合成患者' })).toBeTruthy()
    const secondDateColumn = await screen.findByRole('button', { name: /2026-07-01.*2 条记录/ })
    expect(secondDateColumn.getAttribute('aria-expanded')).toBe('false')
  })

  it('keeps a profile edit conflict visible in the patient library', async () => {
    window.history.replaceState(null, '', '/scenario-data')
    stubScenarioDataWorkspace({ profileAvailable: true, profileUpdateConflict: true })
    const user = userEvent.setup()

    await renderScenarioWorkspace()
    await openRoleWorkspaceTab(userEvent.setup(), '患者库')

    await user.click(await screen.findByRole('button', { name: '编辑档案' }))
    const editSheet = await screen.findByRole('dialog', { name: '编辑档案' })
    await user.click(within(editSheet).getByRole('button', { name: '保存档案' }))

    expect(await within(editSheet).findByText('保存失败')).toBeTruthy()
    expect(within(editSheet).getByText('该合成患者档案已被其他管理员修改。')).toBeTruthy()
  })

  it('opens only an allowlisted visible R4 source resource', async () => {
    window.history.replaceState(null, '', '/scenario-data')
    stubScenarioDataWorkspace({ profileAvailable: true })
    const user = userEvent.setup()

    await renderScenarioWorkspace()
    await openRoleWorkspaceTab(userEvent.setup(), '患者库')

    await user.click(await screen.findByRole('button', { name: /2026-07-01.*2 条记录/ }))
    await user.click(await screen.findByRole('button', { name: /发热.*Condition/ }))

    expect(await screen.findByText(/"resourceType": "Condition"/)).toBeTruthy()
    expect(document.body.textContent).not.toContain('index-condition')
  })

  it('uses clinical operator language for the registrar empty state', async () => {
    stubEmptyRegistrarWorkspace()

    render(<WebApp />)

    expect(await screen.findByText('今日暂无挂号记录；可以先办理挂号，或切换全部查看历史。')).toBeTruthy()
    expect(document.body.textContent).not.toMatch(forbiddenChineseClinicalUiTerms)
  })

  it('uses clinical operator language for the English registrar empty state', async () => {
    localStorage.setItem('clinmesh.preferences:v1', JSON.stringify({
      locale: 'en-US',
      theme: 'light',
    }))
    stubEmptyRegistrarWorkspace()

    render(<WebApp />)

    expect(await screen.findByText('No registrations today. Register a patient or switch to All for history.')).toBeTruthy()
    expect(screen.getByRole('main').textContent).not.toMatch(forbiddenEnglishClinicalUiTerms)
  })

  it('starts a ready Synthetic Case from the default registrar queue and refreshes both queues', async () => {
    let started = false
    let waitingReads = 0
    let registrationReads = 0
    const readyCase = {
      activeBriefRevision: 2,
      birthDate: '1970-01-01',
      caseId: 'synthetic-case-001',
      caseRevision: 3,
      caseType: 'follow-up',
      gender: 'female',
      mrn: 'CMSYN000001',
      name: '张琴',
      profileRevision: 1,
    }
    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/auth/context') return Response.json(registrarSession)
      if (url.pathname === '/api/his/v1/catalogs/registration') {
        return Response.json({
          departments: [{ id: 'department-general-medicine', nameEn: 'General Medicine', nameZh: '全科医学科', version: 1 }],
          locations: [{ id: 'location-outpatient', nameEn: 'Outpatient clinic', nameZh: '门诊诊区', version: 1 }],
          virtualDate: '2026-09-03',
          visitTypes: [{ id: 'visit-general', nameEn: 'General outpatient', nameZh: '普通门诊', priceFen: 2000, version: 1 }],
        })
      }
      if (url.pathname === '/api/his/v1/registration/synthetic-cases') {
        waitingReads += 1
        return Response.json({ items: started ? [] : [readyCase], ...pagination(started ? 0 : 1) })
      }
      if (url.pathname === '/api/his/v1/registrations') {
        registrationReads += 1
        return Response.json(started ? {
          items: [{
            arrivedAt: '2026-09-03T09:00:00+08:00',
            caseId: 'outpatient-case-001',
            encounterId: 'encounter-001',
            encounterVersion: '1',
            patient: {
              birthDate: readyCase.birthDate,
              gender: readyCase.gender,
              id: 'patient-001',
              identifier: readyCase.mrn,
              name: readyCase.name,
              synthetic: true,
              versionId: '1',
            },
            registrationId: 'registration-001',
            registrationNumber: 'CM-OP-20260903-0001',
            registrationStatus: 'registered',
            status: 'awaiting-triage',
            taskId: 'task-triage-001',
            taskVersion: '1',
          }],
          ...pagination(1),
        } : { items: [], ...pagination(0) })
      }
      if (url.pathname === '/api/his/v1/synthetic-cases/synthetic-case-001/actions/start-outpatient-visit') {
        expect(JSON.parse(String(init?.body))).toEqual({
          activeBriefRevision: 2,
          departmentId: 'department-general-medicine',
          expectedCaseRevision: 3,
          locationId: 'location-outpatient',
          visitDate: '2026-09-03',
          visitTypeId: 'visit-general',
        })
        started = true
        return Response.json(commandResponse({
          encounterId: 'encounter-001',
          outpatientCaseId: 'outpatient-case-001',
          patientId: 'patient-001',
          queueTaskId: 'task-triage-001',
          registrationId: 'registration-001',
          status: 'awaiting-triage',
          syntheticCaseId: readyCase.caseId,
        }))
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))
    const user = userEvent.setup()

    render(<WebApp />)

    expect(await screen.findByRole('tab', { name: '待挂号' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: '建档' })).toBeTruthy()
    expect(screen.queryByRole('tab', { name: '新建合成患者' })).toBeNull()
    const selectCase = await screen.findByRole('button', { name: '选择病例 张琴' })
    expect(selectCase.getAttribute('aria-label')).toContain('选择')
    expect(selectCase.getAttribute('aria-pressed')).toBe('false')
    await user.click(selectCase)
    const selectedCase = screen.getByRole('button', { name: '已选择病例 张琴' })
    expect(selectedCase.getAttribute('aria-pressed')).toBe('true')
    expect(await within(screen.getByRole('region', { name: '当前患者' })).findByRole('heading', { name: '张琴' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '取消选择' })).toBeTruthy()
    const confirmRegistration = screen.getByRole('button', { name: '确认挂号' })
    expect(confirmRegistration.hasAttribute('disabled')).toBe(false)
    await user.click(selectedCase)
    expect(screen.getByRole('button', { name: '选择病例 张琴' }).getAttribute('aria-pressed'))
      .toBe('false')
    expect(confirmRegistration.hasAttribute('disabled')).toBe(true)
    await user.click(screen.getByRole('button', { name: '选择病例 张琴' }))
    expect(confirmRegistration.hasAttribute('disabled')).toBe(false)
    await user.click(confirmRegistration)

    expect(await within(screen.getByRole('region', { name: '挂号信息' })).findByText('CM-OP-20260903-0001')).toBeTruthy()
    expect(await within(screen.getByRole('region', { name: '挂号记录' })).findByText('CM-OP-20260903-0001')).toBeTruthy()
    await waitFor(() => {
      expect(waitingReads).toBeGreaterThan(1)
      expect(registrationReads).toBeGreaterThan(1)
    })
    expect(screen.queryByRole('button', { name: '选择病例 张琴' })).toBeNull()
  })

  it('clears a stale Synthetic Case selection and refreshes queues after a start conflict', async () => {
    let caseTaken = false
    let startRequests = 0
    let waitingReads = 0
    let registrationReads = 0
    const readyCase = {
      activeBriefRevision: 1,
      birthDate: '1982-04-12',
      caseId: 'synthetic-case-conflict-001',
      caseRevision: 2,
      caseType: 'new-problem',
      gender: 'male',
      mrn: 'CMSYNCONFLICT01',
      name: '并发病例患者',
      profileRevision: 1,
    }
    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/auth/context') return Response.json(registrarSession)
      if (url.pathname === '/api/his/v1/catalogs/registration') {
        return Response.json({
          departments: [{ id: 'department-general-medicine', nameEn: 'General Medicine', nameZh: '全科医学科', version: 1 }],
          locations: [{ id: 'location-outpatient', nameEn: 'Outpatient clinic', nameZh: '门诊诊区', version: 1 }],
          virtualDate: '2026-09-03',
          visitTypes: [{ id: 'visit-general', nameEn: 'General outpatient', nameZh: '普通门诊', priceFen: 2000, version: 1 }],
        })
      }
      if (url.pathname === '/api/his/v1/registration/synthetic-cases') {
        waitingReads += 1
        return Response.json({
          items: caseTaken ? [] : [readyCase],
          ...pagination(caseTaken ? 0 : 1),
        })
      }
      if (url.pathname === '/api/his/v1/registrations') {
        registrationReads += 1
        return Response.json({ items: [], ...pagination(0) })
      }
      if (url.pathname.includes('/actions/start-outpatient-visit')) {
        startRequests += 1
        caseTaken = true
        return Response.json({
          error: {
            code: 'WORKFLOW_CONFLICT',
            message: 'The Synthetic Case changed while starting',
          },
        }, { status: 409 })
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)

    await user.click(await screen.findByRole('button', { name: `选择病例 ${readyCase.name}` }))
    const confirm = screen.getByRole('button', { name: '确认挂号' })
    await waitFor(() => expect(confirm.hasAttribute('disabled')).toBe(false))
    await user.click(confirm)

    await waitFor(() => {
      expect(startRequests).toBe(1)
      expect(waitingReads).toBeGreaterThan(1)
      expect(registrationReads).toBeGreaterThan(1)
      expect(screen.queryByText(`已选择：${readyCase.name}`)).toBeNull()
    }, { timeout: 3_000 })
    expect(await screen.findByText('操作冲突')).toBeTruthy()
    expect(screen.getByRole('button', { name: '确认挂号' }).hasAttribute('disabled')).toBe(true)
  })

  it('creates a synthetic patient and registers the selected patient from server catalogs', async () => {
    let registered = false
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
      if (url.pathname === '/api/auth/context') return Response.json(registrarSession)
      if (url.pathname === '/api/his/v1/registration/synthetic-cases') {
        // 挂号成功后仍有一位候诊病例，操作栏应给出下一位。
        return Response.json({ items: [{ activeBriefRevision: 1, birthDate: '1982-04-12', caseId: 'synthetic-case-next-001', caseRevision: 1,
          caseType: 'new-problem', gender: 'female', mrn: 'CMSYNNEXT01', name: '合成患者李建国', profileRevision: 1 }], ...pagination(1) })
      }
      if (url.pathname === '/api/his/v1/catalogs/registration') {
        return Response.json({
          departments: [{
            id: 'department-general-medicine',
            nameEn: 'General Medicine',
            nameZh: '全科医学科',
            version: 1,
          }],
          locations: [{
            id: 'location-fever-clinic',
            nameEn: 'Fever clinic',
            nameZh: '发热门诊',
            version: 1,
          }],
          virtualDate: '2026-08-24',
          visitTypes: [{
            id: 'visit-general',
            nameEn: 'General outpatient registration',
            nameZh: '普通门诊挂号费',
            priceFen: 2000,
            version: 1,
          }],
        })
      }
      if (url.pathname === '/api/his/v1/registrations') {
        return Response.json(registered ? {
          items: [{
            arrivedAt: '2026-08-24T09:00:00+08:00',
            caseId: 'case-1',
            encounterId: 'encounter-1',
            encounterVersion: '1',
            patient,
            registrationId: 'registration-1',
            registrationNumber: 'CM-OP-20260824-0001',
            registrationStatus: 'registered',
            status: 'awaiting-triage',
            taskId: 'task-triage-1',
            taskVersion: '1',
          }],
          ...pagination(1),
        } : { items: [], ...pagination(0) })
      }
      if (url.pathname === '/api/his/v1/patients' && init?.method === 'POST') {
        return Response.json(commandResponse({ patient }))
      }
      if (url.pathname === '/api/his/v1/registrations/actions/register') {
        registered = true
        const body = JSON.parse(String(init?.body)) as {
          expectedVersions: Record<string, string>
          input: Record<string, unknown>
        }
        expect(body.expectedVersions).toEqual({ 'Patient/patient-1': '1' })
        expect(body.input).toEqual({
          departmentId: 'department-general-medicine',
          locationId: 'location-fever-clinic',
          patientId: 'patient-1',
          visitDate: '2026-08-24',
          visitTypeId: 'visit-general',
        })
        return Response.json(commandResponse({
          accountId: 'account-1',
          chargeItemId: 'charge-registration-1',
          encounterId: 'encounter-1',
          patientId: 'patient-1',
          queueTaskId: 'task-triage-1',
          registrationId: 'registration-1',
          status: 'awaiting-triage',
          totalFen: 2000,
        }))
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)

    await waitFor(() => expect(window.location.pathname).toBe('/registration'))
    await user.click(await screen.findByRole('tab', { name: '建档' }))
    await user.type(screen.getByLabelText('姓名'), '合成患者周明')
    await user.type(screen.getByLabelText('临时患者标识'), 'CM-SYN-001')
    await user.type(screen.getByLabelText('出生日期'), '1990-01-01')
    await user.click(within(screen.getByRole('group', { name: '性别' })).getByRole('button', { name: '男' }))
    const createPatientButton = screen.getByRole('button', { name: '创建临时患者' })
    expect(createPatientButton.getAttribute('data-agent-confirm')).toBe('创建临时患者')
    await user.click(createPatientButton)

    expect(await within(screen.getByRole('region', { name: '当前患者' })).findByRole('heading', { name: '合成患者周明' })).toBeTruthy()
    expect((await screen.findByRole('combobox', { name: '科室' })).textContent).toContain('全科医学科')
    expect(screen.getByRole('combobox', { name: '号别' }).textContent).toContain('普通门诊挂号费 · ¥20.00')
    expect(screen.getByRole('combobox', { name: '就诊地点' }).textContent).toContain('发热门诊')
    expect(screen.getByRole('button', { name: '取消选择' })).toBeTruthy()
    const confirmRegistrationButton = screen.getByRole('button', { name: '确认挂号' })
    expect(confirmRegistrationButton.getAttribute('data-agent-confirm')).toBe('确认挂号')
    await user.click(confirmRegistrationButton)

    expect(await screen.findByText('已完成挂号，等待分诊护士接诊')).toBeTruthy()
    expect(await within(screen.getByRole('region', { name: '挂号信息' })).findByText('CM-OP-20260824-0001')).toBeTruthy()
    expect(await within(screen.getByRole('region', { name: '挂号记录' })).findByText('CM-OP-20260824-0001')).toBeTruthy()
    await user.click(within(screen.getByRole('region', { name: '当前操作' })).getByRole('button', { name: '下一位：合成患者李建国' }))
    expect(await within(screen.getByRole('region', { name: '当前患者' })).findByRole('heading', { name: '合成患者李建国' })).toBeTruthy()
  })

  it('exposes patient-search loading and service errors at the Web seam', async () => {
    window.history.replaceState(null, '', '/registration')
    let resolvePatientSearch: (response: Response) => void = () => undefined
    const patientSearch = new Promise<Response>((resolve) => {
      resolvePatientSearch = resolve
    })
    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/auth/context') return Response.json(registrarSession)
      if (url.pathname === '/api/his/v1/registration/synthetic-cases') {
        return Response.json({ items: [], ...pagination(0) })
      }
      if (url.pathname === '/api/his/v1/catalogs/registration') {
        return Response.json({ departments: [], locations: [], virtualDate: '2026-08-24', visitTypes: [] })
      }
      if (url.pathname === '/api/his/v1/registrations') {
        return Response.json({ items: [], ...pagination(0) })
      }
      if (url.pathname === '/api/his/v1/patients') return patientSearch
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)

    await user.click(await screen.findByRole('tab', { name: '检索' }))
    await user.type(await screen.findByLabelText('姓名、门诊号或合成标识'), 'CM-SYN-404')
    await user.click(screen.getByRole('button', { name: '搜索' }))

    expect(await screen.findByRole('status', { name: '正在检索患者' })).toBeTruthy()

    await act(async () => {
      resolvePatientSearch(Response.json({
        error: { code: 'SERVICE_UNAVAILABLE', message: '患者目录暂时不可用' },
      }, { status: 503 }))
    })
    expect(await screen.findByText('患者检索不可用')).toBeTruthy()
    expect(screen.getByText('服务暂时无法完成请求，请稍后重试。')).toBeTruthy()
  })

  it('distinguishes a registration conflict from a generic operation failure', async () => {
    window.history.replaceState(null, '', '/registration')
    const patient = {
      birthDate: '1990-05-10',
      gender: 'male',
      id: 'patient-conflict',
      identifier: 'CM-SYN-CONFLICT',
      name: '合成并发患者',
      synthetic: true,
      versionId: '3',
    }
    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/auth/context') return Response.json(registrarSession)
      if (url.pathname === '/api/his/v1/registration/synthetic-cases') {
        return Response.json({ items: [], ...pagination(0) })
      }
      if (url.pathname === '/api/his/v1/catalogs/registration') {
        return Response.json({
          departments: [{
            id: 'department-general-medicine',
            nameEn: 'General Medicine',
            nameZh: '全科医学科',
            version: 1,
          }],
          locations: [{
            id: 'location-fever-clinic',
            nameEn: 'Fever clinic',
            nameZh: '发热门诊',
            version: 1,
          }],
          virtualDate: '2026-08-24',
          visitTypes: [{
            id: 'visit-general',
            nameEn: 'General outpatient registration',
            nameZh: '普通门诊挂号费',
            priceFen: 2000,
            version: 1,
          }],
        })
      }
      if (url.pathname === '/api/his/v1/registrations') {
        return Response.json({ items: [], ...pagination(0) })
      }
      if (url.pathname === '/api/his/v1/patients') {
        return Response.json({ items: [patient], ...pagination(1) })
      }
      if (url.pathname === '/api/his/v1/registrations/actions/register') {
        return Response.json({
          error: {
            code: 'WORKFLOW_CONFLICT',
            message: 'The patient already has an active outpatient case',
          },
        }, { status: 409 })
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)

    await user.click(await screen.findByRole('tab', { name: '检索' }))
    await user.type(await screen.findByLabelText('姓名、门诊号或合成标识'), patient.identifier)
    await user.click(screen.getByRole('button', { name: '搜索' }))
    await user.click(await screen.findByRole('button', { name: `选择患者 ${patient.name}` }))
    await user.click(screen.getByRole('button', { name: '确认挂号' }))

    expect(await screen.findByText('操作冲突')).toBeTruthy()
    expect(screen.getByText('当前业务状态或前置条件不满足，请核对病例信息后重试。')).toBeTruthy()
  })

  it('keeps a long Chinese patient name available through search and selection', async () => {
    window.history.replaceState(null, '', '/registration')
    const longName = '合成患者用于验证窄视口下超长中文姓名仍可被完整识别与选择'
    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/auth/context') return Response.json(registrarSession)
      if (url.pathname === '/api/his/v1/registration/synthetic-cases') {
        return Response.json({ items: [], ...pagination(0) })
      }
      if (url.pathname === '/api/his/v1/catalogs/registration') {
        return Response.json({ departments: [], locations: [], virtualDate: '2026-08-24', visitTypes: [] })
      }
      if (url.pathname === '/api/his/v1/registrations') {
        return Response.json({ items: [], ...pagination(0) })
      }
      if (url.pathname === '/api/his/v1/patients') {
        return Response.json({
          items: [{
            id: 'patient-long-name',
            identifier: 'CM-SYN-LONG-NAME',
            name: longName,
            synthetic: true,
            versionId: '1',
          }],
          ...pagination(1),
        })
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)

    await user.click(await screen.findByRole('tab', { name: '检索' }))
    await user.type(await screen.findByLabelText('姓名、门诊号或合成标识'), 'CM-SYN-LONG-NAME')
    await user.click(screen.getByRole('button', { name: '搜索' }))
    await user.click(await screen.findByRole('button', { name: `选择患者 ${longName}` }))

    expect(await within(screen.getByRole('region', { name: '当前患者' })).findByRole('heading', { name: longName })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '取消选择' }))
    expect(screen.queryByRole('region', { name: '当前患者' })).toBeNull()
    expect(screen.getByRole('button', { name: '确认挂号' }).hasAttribute('disabled')).toBe(true)
  })

  it('navigates the registration queue to the requested server page', async () => {
    const requestedPages: number[] = []
    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/auth/context') return Response.json(registrarSession)
      if (url.pathname === '/api/his/v1/registration/synthetic-cases') {
        return Response.json({ items: [], ...pagination(0) })
      }
      if (url.pathname === '/api/his/v1/catalogs/registration') {
        return Response.json({
          departments: [{
            id: 'department-general-medicine',
            nameEn: 'General Medicine',
            nameZh: '全科医学科',
            version: 1,
          }],
          locations: [{
            id: 'location-fever-clinic',
            nameEn: 'Fever clinic',
            nameZh: '发热门诊',
            version: 1,
          }],
          virtualDate: '2026-08-24',
          visitTypes: [{
            id: 'visit-general',
            nameEn: 'General outpatient registration',
            nameZh: '普通门诊挂号费',
            priceFen: 2000,
            version: 1,
          }],
        })
      }
      if (url.pathname === '/api/his/v1/registrations') {
        const page = Number(url.searchParams.get('page') ?? '1')
        requestedPages.push(page)
        const sequence = page === 1 ? '0001' : '0021'
        return Response.json({
          items: [{
            arrivedAt: '2026-08-24T09:00:00+08:00',
            caseId: `case-${sequence}`,
            encounterId: `encounter-${sequence}`,
            encounterVersion: '1',
            patient: {
              id: `patient-${sequence}`,
              identifier: `CM-SYN-${sequence}`,
              name: `合成分页患者${sequence}`,
              synthetic: true,
              versionId: '1',
            },
            registrationId: `registration-${sequence}`,
            registrationNumber: `CM-OP-20260824-${sequence}`,
            registrationStatus: 'registered',
            status: 'awaiting-triage',
            taskId: `task-${sequence}`,
            taskVersion: '1',
          }],
          page,
          pageSize: 20,
          total: 21,
        })
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))

    render(<WebApp />)
    expect(await screen.findByText('CM-OP-20260824-0001')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: '全部' }))
    await userEvent.click(screen.getByRole('button', { name: '下一页' }))
    expect(await screen.findByText('CM-OP-20260824-0021')).toBeTruthy()
    expect(requestedPages).toContain(2)
  })

  it('records structured triage and moves the case to the completed queue', async () => {
    let triaged = false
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
      arrivedAt: '2026-08-24T09:00:00+08:00',
      caseId: 'case-1',
      department: {
        id: 'department-general-medicine',
        nameEn: 'General Medicine',
        nameZh: '全科医学科',
      },
      encounterId: 'encounter-1',
      encounterVersion: triaged ? '2' : '1',
      location: {
        id: 'location-fever-clinic',
        nameEn: 'Fever clinic',
        nameZh: '门诊诊疗区',
      },
      patient,
      registrationNumber: 'CM-OP-20260824-0001',
      riskFlags: [{ code: 'PENICILLIN', display: '青霉素过敏' }],
      status: triaged ? 'awaiting-doctor' : 'awaiting-triage',
      taskId: 'task-triage-1',
      taskVersion: triaged ? '2' : '1',
      visitType: {
        id: 'visit-general',
        nameEn: 'General outpatient registration',
        nameZh: '普通门诊挂号费',
      },
    }
    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/auth/context') return Response.json(triageNurseSession)
      if (url.pathname === '/api/his/v1/triage/queue') {
        const status = url.searchParams.get('status') ?? 'pending'
        const hasItem = status === (triaged ? 'completed' : 'pending')
        return Response.json({
          items: hasItem ? [queueItem] : [],
          ...pagination(hasItem ? 1 : 0),
        })
      }
      if (url.pathname === '/api/his/v1/encounters/encounter-1/actions/record-triage') {
        const body = JSON.parse(String(init?.body)) as {
          expectedVersions: Record<string, string>
          input: Record<string, unknown>
        }
        expect(body.expectedVersions).toEqual({
          'Encounter/encounter-1': '1',
          'Task/task-triage-1': '1',
        })
        expect(body.input).toEqual({
          acuityCode: 'level-3',
          bloodPressure: { diastolicMmHg: 82, systolicMmHg: 126 },
          chiefComplaint: '发热伴咽痛两天',
          oxygenSaturationPct: 97,
          pulseBpm: 88,
          respirationBpm: 20,
          temperatureC: 38.2,
        })
        triaged = true
        return Response.json(commandResponse({
          doctorTaskId: 'task-doctor-1',
          encounterId: 'encounter-1',
          encounterVersion: '2',
          observationId: 'observation-triage-1',
          status: 'awaiting-doctor',
        }))
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))
    const user = userEvent.setup()
    render(<WebApp />)
    await waitForRoleWorkspace()

    expect(await screen.findByRole('tab', { name: '待分诊' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: '已分诊' })).toBeTruthy()
    expect(screen.queryByRole('tab', { name: '异常' })).toBeNull()
    expect(await screen.findByRole('listitem', { name: '选择病例 合成患者周明' })).toBeTruthy()
    expect(within(screen.getByRole('region', { name: '当前患者' })).getByText('合成患者周明')).toBeTruthy()
    expect(screen.getByText('青霉素过敏').getAttribute('data-variant')).toBe('destructive')
    expect(screen.queryByText('department-general-medicine')).toBeNull()
    expect(screen.queryByText('location-fever-clinic')).toBeNull()
    expect(screen.queryByText('visit-general')).toBeNull()
    expect(screen.queryByText('默认值不是测量结果')).toBeNull()
    expect(screen.queryByText('Default values are not measurements')).toBeNull()

    const temperatureInput = screen.getByLabelText<HTMLInputElement>('体温（°C）')
    const pulseInput = screen.getByLabelText<HTMLInputElement>('脉搏（次/分）')
    const respirationInput = screen.getByLabelText<HTMLInputElement>('呼吸（次/分）')
    const systolicInput = screen.getByLabelText<HTMLInputElement>('收缩压（mmHg）')
    const diastolicInput = screen.getByLabelText<HTMLInputElement>('舒张压（mmHg）')
    const oxygenInput = screen.getByLabelText<HTMLInputElement>('血氧饱和度（%）')
    const weightInput = screen.getByLabelText<HTMLInputElement>('体重 (kg，选填)')
    const heightInput = screen.getByLabelText<HTMLInputElement>('身高 (cm，选填)')
    const requiredVitalInputs = [temperatureInput, pulseInput, respirationInput, systolicInput, diastolicInput, oxygenInput]
    const assessment = within(temperatureInput.form!)
    for (const input of [...requiredVitalInputs, weightInput, heightInput]) {
      expect(input.value).toBe('')
    }
    for (const input of requiredVitalInputs) {
      expect(input.getAttribute('aria-invalid')).toBeNull()
    }
    expect(assessment.queryByText(/请输入\d+–\d+范围内的有效数值/)).toBeNull()

    const completeButton = screen.getByRole<HTMLButtonElement>('button', { name: '完成分诊' })
    expect(completeButton.disabled).toBe(true)

    expect(within(screen.getByRole('group', { name: '分诊级别' }))
      .getByRole('button', { name: '三级 · 急症' }).getAttribute('aria-pressed')).toBe('false')
    await user.click(within(screen.getByRole('group', { name: '分诊级别' }))
      .getByRole('button', { name: '三级 · 急症' }))
    expect(within(screen.getByRole('group', { name: '分诊级别' }))
      .getByRole('button', { name: '三级 · 急症' }).getAttribute('aria-pressed')).toBe('true')

    await user.type(screen.getByLabelText('主诉'), '发热伴咽痛两天')
    expect(completeButton.disabled).toBe(true)

    await user.type(temperatureInput, '46')
    expect(temperatureInput.getAttribute('aria-invalid')).toBe('true')
    expect(assessment.getByText('请输入30–45范围内的有效数值')).toBeTruthy()
    await user.type(pulseInput, '88')
    await user.type(respirationInput, '20')
    await user.type(systolicInput, '126')
    await user.type(diastolicInput, '82')
    expect(completeButton.disabled).toBe(true)

    await user.type(oxygenInput, '97')
    expect(completeButton.disabled).toBe(true)

    await user.clear(temperatureInput)
    await user.type(temperatureInput, '38.2')
    expect(temperatureInput.getAttribute('aria-invalid')).toBeNull()
    expect(assessment.queryByText('请输入30–45范围内的有效数值')).toBeNull()
    expect(completeButton.disabled).toBe(false)
    await user.click(completeButton)

    expect(await screen.findByText('分诊完成')).toBeTruthy()
    await user.click(screen.getByRole('tab', { name: '已分诊' }))
    expect(await screen.findByRole('listitem', { name: '选择病例 合成患者周明' })).toBeTruthy()
  })

  it('starts with empty required vitals and omits the default-value notice in English locale', async () => {
    window.localStorage.setItem('clinmesh.preferences:v1', JSON.stringify({
      fontSize: 'standard',
      locale: 'en-US',
      theme: 'light',
    }))
    let submittedInput: Record<string, unknown> | undefined
    const queueItem = {
      arrivedAt: '2026-08-24T09:00:00+08:00',
      caseId: 'case-en-1',
      department: { id: 'department-general-medicine', nameEn: 'General Medicine', nameZh: '全科医学科' },
      encounterId: 'encounter-en-1',
      encounterVersion: '1',
      location: { id: 'location-fever-clinic', nameEn: 'Outpatient Clinic', nameZh: '门诊诊疗区' },
      patient: {
        birthDate: '1990-05-10',
        gender: 'female',
        id: 'patient-en-1',
        identifier: 'CM-SYN-EN-001',
        name: 'Synthetic Patient Lin',
        synthetic: true,
        versionId: '1',
      },
      registrationNumber: 'CM-OP-20260824-0002',
      riskFlags: [],
      status: 'awaiting-triage',
      taskId: 'task-triage-en-1',
      taskVersion: '1',
      visitType: { id: 'visit-general', nameEn: 'General outpatient registration', nameZh: '普通门诊挂号费' },
    }
    vi.stubGlobal('fetch', documentQualityFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/auth/context') return Response.json(triageNurseSession)
      if (url.pathname === '/api/his/v1/triage/queue') {
        const status = url.searchParams.get('status') ?? 'pending'
        const hasItem = status === (submittedInput === undefined ? 'pending' : 'completed')
        return Response.json({ items: hasItem ? [queueItem] : [], ...pagination(hasItem ? 1 : 0) })
      }
      if (url.pathname === '/api/his/v1/encounters/encounter-en-1/actions/record-triage') {
        submittedInput = (JSON.parse(String(init?.body)) as { input: Record<string, unknown> }).input
        return Response.json(commandResponse({
          doctorTaskId: 'task-doctor-en-1',
          encounterId: 'encounter-en-1',
          encounterVersion: '2',
          observationId: 'observation-triage-en-1',
          status: 'awaiting-doctor',
        }))
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))

    const user = userEvent.setup()
    render(<WebApp />)

    expect(await screen.findByRole('heading', { name: 'Triage assessment' })).toBeTruthy()
    await user.click(await screen.findByRole('tab', { name: 'Pending' }))
    const temperature = await screen.findByLabelText<HTMLInputElement>('Temperature (°C)')
    expect(within(await screen.findByRole('region', { name: 'Current patient' })).getByText(queueItem.patient.name)).toBeTruthy()
    expect(temperature.closest('[lang]')?.getAttribute('lang')).toBe('en-US')
    expect(screen.queryByText('Default values are not measurements')).toBeNull()
    expect(screen.queryByText('默认值不是测量结果')).toBeNull()

    const pulse = screen.getByLabelText<HTMLInputElement>('Pulse (bpm)')
    const respiration = screen.getByLabelText<HTMLInputElement>('Respiration (breaths/min)')
    const systolic = screen.getByLabelText<HTMLInputElement>('Systolic pressure (mmHg)')
    const diastolic = screen.getByLabelText<HTMLInputElement>('Diastolic pressure (mmHg)')
    const oxygen = screen.getByLabelText<HTMLInputElement>('Oxygen saturation (%)')
    const weight = screen.getByLabelText<HTMLInputElement>('Weight (kg, optional)')
    const height = screen.getByLabelText<HTMLInputElement>('Height (cm, optional)')
    const requiredInputs = [temperature, pulse, respiration, systolic, diastolic, oxygen]
    const assessment = within(temperature.form!)
    for (const input of [...requiredInputs, weight, height]) {
      expect(input.value).toBe('')
    }
    for (const input of requiredInputs) {
      expect(input.getAttribute('aria-invalid')).toBeNull()
    }
    expect(assessment.queryByText(/Enter a valid number from \d+ to \d+/)).toBeNull()

    const completeButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Complete triage' })
    expect(completeButton.disabled).toBe(true)

    await user.type(screen.getByLabelText('Chief complaint'), 'Dizziness for two days')
    await user.click(within(screen.getByRole('group', { name: 'Triage acuity' })).getByRole('button', { name: 'Level 3 · Urgent' }))
    expect(completeButton.disabled).toBe(true)

    await user.type(temperature, '46')
    expect(temperature.getAttribute('aria-invalid')).toBe('true')
    expect(assessment.getByText('Enter a valid number from 30 to 45')).toBeTruthy()
    expect(temperature.getAttribute('aria-describedby')?.split(/\s+/)).toContain('triage-temperature-error')
    await user.clear(temperature)
    await user.type(temperature, '36.9')
    expect(temperature.getAttribute('aria-invalid')).toBeNull()
    // Exercise the delayed SDK announcement while checking the current form error.
    expect(await screen.findByText('Enter a valid number from 30 to 45', { selector: '[data-ui-sdk-announcer]' })).toBeTruthy()
    expect(assessment.queryByText('Enter a valid number from 30 to 45')).toBeNull()
    expect(temperature.getAttribute('aria-describedby')?.split(/\s+/)).not.toContain('triage-temperature-error')
    await user.type(pulse, '78')
    await user.type(respiration, '17')
    await user.type(systolic, '124')
    await user.type(diastolic, '76')
    expect(completeButton.disabled).toBe(true)
    await user.type(oxygen, '99')
    expect(completeButton.disabled).toBe(false)

    await user.click(completeButton)
    await waitFor(() => expect(submittedInput).toEqual({
      acuityCode: 'level-3',
      bloodPressure: { diastolicMmHg: 76, systolicMmHg: 124 },
      chiefComplaint: 'Dizziness for two days',
      oxygenSaturationPct: 99,
      pulseBpm: 78,
      respirationBpm: 17,
      temperatureC: 36.9,
    }))
  })

})
