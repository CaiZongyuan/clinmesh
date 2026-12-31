// @vitest-environment jsdom
import type { SessionContext } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GoldenCaseEntry } from './golden-case-entry.tsx'

const clients: QueryClient[] = []
afterEach(() => {
  cleanup()
  clients.splice(0).forEach(client => client.clear())
  sessionStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const doctorSession: SessionContext = {
  worldMode: 'sandbox',
  user: {
    email: 'doctor@demo.clinmesh.local',
    id: 'actor-outpatient-doctor',
    name: '合成门诊医生',
  },
  actor: {
    actorId: 'actor-outpatient-doctor',
    actorKind: 'human',
    epoch: 'epoch-1',
    practitionerId: 'practitioner-outpatient-doctor',
    practitionerRoleId: 'practitioner-role-outpatient-doctor',
    roleCode: 'outpatient-doctor',
    scenarioRunId: 'run-1',
    workspaceId: 'ws-1',
  },
  availableRoles: [],
}

function renderEntry(props: Partial<Parameters<typeof GoldenCaseEntry>[0]> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  clients.push(client)
  return render(
    <QueryClientProvider client={client}>
      <GoldenCaseEntry locale="zh-CN" session={doctorSession} {...props} />
    </QueryClientProvider>,
  )
}

function exampleRun() {
  return {
    draftId: 'chest-b',
    caseId: 'syn-case-b1',
    patientName: '林婉清',
    caseTitle: '间断活动后胸闷两周',
    selection: {
      draftId: 'chest-b',
      version: '2026-12-15.r1',
      runId: '11111111-1111-4111-8111-111111111111',
      previsitMode: 'ai',
      participation: 'ai',
      handoff: 'automatic',
    },
    stage: 'doctor',
    startedAt: '2026-12-16T09:12:00+08:00',
    encounterStatus: 'in-progress',
    reportedCount: 3,
    outpatientCaseId: 'outpatient-case-b1',
    registrationId: 'reg-b1',
    encounterId: 'enc-b1',
    pendingItems: [],
  }
}

describe('GoldenCaseEntry', () => {
  it('呈现 3 张干净中性的黄金案例卡片（两例冠心病 + 周明远三维 CT 演示），无支付故障开关、无答案泄漏标签，保留冠心病预问诊默认亲自体验', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname.endsWith('/golden-pack/active') || url.pathname.endsWith('/golden-pack/unfinished')) return Response.json([])
      return Response.json({})
    }))

    const { container } = renderEntry()
    const caseGroup = await screen.findByRole('group', { name: '病例' })
    const caseButtons = caseGroup.querySelectorAll('button')
    expect(caseButtons).toHaveLength(3)

    const allText = container.textContent ?? ''
    expect(allText).not.toMatch(/支付故障|主例|对照|阳性|阴性|显著狭窄|重度狭窄|未见明显狭窄|非小细胞肺癌|肺癌|肿块/)
    expect(screen.getByRole('button', { name: /周明远 · 持续刺激性干咳三周/ })).toBeTruthy()

    const humanPrevisitBtn = screen.getByRole('button', { name: /亲自体验预问诊/ })
    const aiPrevisitBtn = screen.getByRole('button', { name: 'AI 自动完成预问诊' })
    expect(humanPrevisitBtn.getAttribute('aria-pressed')).toBe('true')
    expect(aiPrevisitBtn.getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByRole('group', { name: '诊中患者方式' })).toBeTruthy()
    expect(screen.getByRole('group', { name: '岗位办理' })).toBeTruthy()
  })

  it('选中周明远三维 CT 黄金病例时自动收起预问诊/诊中/交接选项，点击一键开始展示不弹新标签页并直达检验页签', async () => {
    const prepareBodies: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname.endsWith('/golden-pack/active') || url.pathname.endsWith('/golden-pack/unfinished')) return Response.json([])
      if (url.pathname.endsWith('/golden-pack/prepare') && init?.method === 'POST') {
        prepareBodies.push(JSON.parse(String(init.body)))
        return Response.json({
          auditId: 'audit-ct-3d',
          requestId: 'req-ct-3d',
          warnings: [],
          effects: [],
          data: {
            packageId: 'chest-ct-3d-instant',
            packageVersion: '2026-12-15.r1',
            name: '胸部影像门诊演示',
            nameEn: 'Chest CT 3D outpatient demo',
            readyCount: 1,
            totalCount: 1,
            cases: [{
              draftId: 'chest-ct-3d',
              title: '持续刺激性干咳三周伴胸部影像评估',
              titleEn: 'Three weeks of persistent dry cough with chest CT evaluation',
              recommendedEntry: 'outpatient',
              profileId: 'prof-ct-3d',
              sourceHash: 'c'.repeat(64),
              case: null,
            }],
            handoff: {
              stage: 'doctor',
              outpatientCaseId: 'case-zhou-ct-3d',
              registrationId: 'reg-zhou-ct-3d',
              encounterId: 'enc-zhou-ct-3d',
            },
          },
        })
      }
      return Response.json({})
    }))

    const openSpy = vi.spyOn(window, 'open')
    const onContinue = vi.fn()
    renderEntry({ onContinue })
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: /周明远 · 持续刺激性干咳三周/ }))

    // 冠心病三组选项收起，切换为一键三维影像演示说明与按钮
    expect(screen.queryByRole('group', { name: '预问诊方式' })).toBeNull()
    expect(screen.queryByRole('group', { name: '诊中患者方式' })).toBeNull()
    expect(screen.queryByRole('group', { name: '岗位办理' })).toBeNull()
    expect(screen.getByTestId('golden-case-instant-ct-summary')).toBeTruthy()

    await user.click(screen.getByRole('button', { name: '一键开始展示' }))

    expect(openSpy).not.toHaveBeenCalled()
    await waitFor(() => expect(prepareBodies).toHaveLength(1))
    expect(prepareBodies[0]).toMatchObject({
      input: {
        journey: 'coronary-outpatient',
        selection: {
          draftId: 'chest-ct-3d',
          handoff: 'automatic',
          participation: 'human',
          previsitMode: 'human',
        },
      },
    })
    await waitFor(() => expect(onContinue).toHaveBeenCalledWith('case-zhou-ct-3d', {
      initialSection: 'laboratory',
      investigationCategory: 'imaging',
    }))
    openSpy.mockRestore()
  })

  it('周明远已有活动体验时点继续上次直接切回检验页签；本地未安装素材时展示清晰中文安装指引', async () => {
    const activeZhou = {
      draftId: 'chest-ct-3d',
      caseId: 'syn-case-zhou-1',
      patientName: '周明远',
      caseTitle: '持续刺激性干咳三周伴胸部影像评估',
      selection: {
        draftId: 'chest-ct-3d',
        version: '2026-12-15.r1',
        runId: '44444444-4444-4444-8444-444444444444',
        previsitMode: 'human',
        participation: 'human',
        handoff: 'automatic',
      },
      stage: 'doctor',
      startedAt: '2026-12-31T09:00:00+08:00',
      encounterStatus: 'in-progress',
      reportedCount: 1,
      outpatientCaseId: 'outpatient-zhou-1',
      registrationId: 'reg-zhou-1',
      encounterId: 'enc-zhou-1',
      pendingItems: [],
    }
    let missingAsset = false
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname.endsWith('/golden-pack/active')) return Response.json(missingAsset ? [] : [activeZhou])
      if (url.pathname.endsWith('/golden-pack/prepare') && init?.method === 'POST') {
        return Response.json({
          error: {
            code: 'GOLDEN_CASE_IMAGING_ASSET_NOT_INSTALLED',
            message: '本地尚未安装胸部 CT 影像素材，请先运行 pnpm imaging:sync 安装后再启动三维影像演示病例',
          },
        }, { status: 409 })
      }
      return Response.json({})
    }))

    const onContinue = vi.fn()
    const first = renderEntry({ onContinue })
    const user = userEvent.setup()

    const zhouBtn = await screen.findByRole('button', { name: /周明远 · 持续刺激性干咳三周/ })
    await waitFor(() => expect(zhouBtn.textContent).toContain('进行中'))
    await user.click(zhouBtn)
    await user.click(await screen.findByRole('button', { name: '继续上次' }))
    expect(onContinue).toHaveBeenCalledWith('outpatient-zhou-1', {
      initialSection: 'laboratory',
      investigationCategory: 'imaging',
    })
    first.unmount()
    sessionStorage.clear()

    // 素材缺失 409 时展示明确的 pnpm imaging:sync 指引而非泛化冲突提示
    missingAsset = true
    renderEntry()
    await user.click(await screen.findByRole('button', { name: /周明远 · 持续刺激性干咳三周/ }))
    await user.click(screen.getByRole('button', { name: '一键开始展示' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('pnpm imaging:sync')
  })

  it('previsitMode 为 human 且后端返回患者入口链接时，通过同步预开新标签页打开 /p/previsit（零 iframe、切断 opener），同时保留原页并进入医生站', async () => {
    const entryPath = `/p/previsit#${'a'.repeat(43)}`
    let releasePrepare!: () => void
    const prepareGate = new Promise<void>(resolve => { releasePrepare = resolve })
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname.endsWith('/golden-pack/active') || url.pathname.endsWith('/golden-pack/unfinished')) return Response.json([])
      if (url.pathname.endsWith('/golden-pack/prepare') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { input: { selection: { previsitMode: string } } }
        expect(body.input.selection.previsitMode).toBe('human')
        await prepareGate
        return Response.json({
          auditId: 'audit-1',
          requestId: 'req-1',
          warnings: [],
          effects: [],
          data: {
            packageId: 'chest-outpatient-ai-previsit-human',
            packageVersion: '2026-12-15.r1',
            name: '冠心病门诊评估',
            nameEn: 'Coronary outpatient assessment',
            readyCount: 1,
            totalCount: 1,
            cases: [{
              draftId: 'chest-a',
              title: '劳力性胸闷三周伴外院资料',
              titleEn: 'Exertional chest tightness',
              recommendedEntry: 'outpatient',
              profileId: 'prof-1',
              sourceHash: 'a'.repeat(64),
              case: null,
            }],
            handoff: {
              stage: 'doctor',
              outpatientCaseId: 'case-1',
              registrationId: 'reg-1',
              encounterId: 'enc-1',
              patientEntryPath: entryPath,
            },
          },
        })
      }
      return Response.json({
        packageId: 'chest-outpatient-ai-previsit-human',
        packageVersion: '2026-12-15.r1',
        name: '冠心病门诊评估',
        nameEn: 'Coronary outpatient assessment',
        readyCount: 1,
        totalCount: 1,
        cases: [{
          draftId: 'chest-a',
          title: '劳力性胸闷三周伴外院资料',
          titleEn: 'Exertional chest tightness',
          recommendedEntry: 'outpatient',
          profileId: 'prof-1',
          sourceHash: 'a'.repeat(64),
          case: null,
        }],
        handoff: { stage: 'doctor', outpatientCaseId: 'case-1', registrationId: 'reg-1', encounterId: 'enc-1' },
      })
    }))

    const placeholderTab = {
      closed: false,
      opener: window as Window | null,
      location: { replace: vi.fn() },
      focus: vi.fn(),
      close: vi.fn(function (this: { closed: boolean }) { this.closed = true }),
    }
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(placeholderTab as unknown as Window)
    const onContinue = vi.fn()
    const { container } = renderEntry({ onContinue })
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: '开始体验' }))

    // 在 prepare 返回前即已同步预开空白标签页并切断 opener，规避浏览器异步弹窗拦截
    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(openSpy).toHaveBeenCalledWith('about:blank', '_blank')
    expect(placeholderTab.opener).toBeNull()
    expect(placeholderTab.location.replace).not.toHaveBeenCalled()

    releasePrepare()

    const expectedUrl = new URL(entryPath, window.location.origin).href
    await waitFor(() => expect(placeholderTab.location.replace).toHaveBeenCalledWith(expectedUrl))
    expect(placeholderTab.focus).toHaveBeenCalledTimes(1)
    expect(placeholderTab.close).not.toHaveBeenCalled()
    await waitFor(() => expect(onContinue).toHaveBeenCalledWith('case-1'))
    expect(container.querySelector('iframe')).toBeNull()
    openSpy.mockRestore()
  })

  it('prepare 返回失败或缺少 patientEntryPath 时关闭预开空白标签页；manual 与 ai 模式不预开新标签页', async () => {
    let mode: 'error-409' | 'no-link' | 'manual' = 'error-409'
    let manualPrepared = false
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname.endsWith('/golden-pack/active') || url.pathname.endsWith('/golden-pack/unfinished')) return Response.json([])
      if (url.pathname.endsWith('/golden-pack/prepare') && init?.method === 'POST') {
        if (mode === 'manual') manualPrepared = true
        if (mode === 'error-409') {
          return Response.json({
            error: {
              code: 'GOLDEN_CASE_ALREADY_ACTIVE',
              message: '已有进行中的体验',
              details: { activeRun: exampleRun() },
            },
          }, { status: 409 })
        }
        return Response.json({
          auditId: 'audit-no-link',
          requestId: 'req-no-link',
          warnings: [],
          effects: [],
          data: {
            packageId: 'chest-outpatient-manual',
            packageVersion: '2026-12-15.r1',
            name: '冠心病门诊评估',
            nameEn: 'Coronary outpatient assessment',
            readyCount: 1,
            totalCount: 1,
            cases: [{
              draftId: 'chest-a',
              title: '劳力性胸闷三周伴外院资料',
              titleEn: 'Exertional chest tightness',
              recommendedEntry: 'outpatient',
              profileId: 'prof-1',
              sourceHash: 'a'.repeat(64),
              case: null,
            }],
            handoff: {
              stage: mode === 'manual' ? 'registration' : 'doctor',
              outpatientCaseId: 'case-no-link',
              registrationId: mode === 'manual' ? undefined : 'reg-no-link',
            },
          },
        })
      }
      return Response.json({})
    }))

    const createTab = () => ({
      closed: false,
      opener: window as Window | null,
      location: { replace: vi.fn() },
      focus: vi.fn(),
      close: vi.fn(function (this: { closed: boolean }) { this.closed = true }),
    })
    const tabFor409 = createTab()
    const tabForNoLink = createTab()
    const openSpy = vi.spyOn(window, 'open')
      .mockReturnValueOnce(tabFor409 as unknown as Window)
      .mockReturnValueOnce(tabForNoLink as unknown as Window)

    const user = userEvent.setup()
    const { unmount } = renderEntry()

    // 1) 409 冲突时立即关闭预开空白页并弹出恢复对话
    await user.click(await screen.findByRole('button', { name: '开始体验' }))
    await waitFor(() => expect(tabFor409.close).toHaveBeenCalledTimes(1))
    expect(await screen.findByRole('dialog')).toBeTruthy()
    unmount()
    sessionStorage.clear()

    // 2) 响应未返回 patientEntryPath 时关闭预开空白页
    mode = 'no-link'
    const second = renderEntry()
    await user.click(await screen.findByRole('button', { name: '开始体验' }))
    await waitFor(() => expect(tabForNoLink.close).toHaveBeenCalledTimes(1))
    expect(tabForNoLink.location.replace).not.toHaveBeenCalled()
    second.unmount()
    sessionStorage.clear()

    // 3) 逐岗核对（manual）不调用 window.open
    openSpy.mockClear()
    mode = 'manual'
    renderEntry()
    await user.click(await screen.findByRole('button', { name: '逐岗核对' }))
    await user.click(screen.getByRole('button', { name: '开始体验' }))
    await waitFor(() => expect(manualPrepared).toBe(true))
    expect(openSpy).not.toHaveBeenCalled()
    openSpy.mockRestore()
  })

  it('浏览器拦截 window.open 时不覆盖当前页，展示带 noopener noreferrer 的新标签页兜底链接并在点击后继续进入医生站', async () => {
    const entryPath = `/p/previsit#${'b'.repeat(43)}`
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname.endsWith('/golden-pack/active') || url.pathname.endsWith('/golden-pack/unfinished')) return Response.json([])
      if (url.pathname.endsWith('/golden-pack/prepare') && init?.method === 'POST') {
        return Response.json({
          auditId: 'audit-blocked',
          requestId: 'req-blocked',
          warnings: [],
          effects: [],
          data: {
            packageId: 'chest-outpatient-ai-previsit-human',
            packageVersion: '2026-12-15.r1',
            name: '冠心病门诊评估',
            nameEn: 'Coronary outpatient assessment',
            readyCount: 1,
            totalCount: 1,
            cases: [{
              draftId: 'chest-a',
              title: '劳力性胸闷三周伴外院资料',
              titleEn: 'Exertional chest tightness',
              recommendedEntry: 'outpatient',
              profileId: 'prof-1',
              sourceHash: 'a'.repeat(64),
              case: null,
            }],
            handoff: {
              stage: 'doctor',
              outpatientCaseId: 'case-blocked',
              registrationId: 'reg-blocked',
              encounterId: 'enc-blocked',
              patientEntryPath: entryPath,
            },
          },
        })
      }
      return Response.json({})
    }))

    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null)
    const onContinue = vi.fn()
    renderEntry({ onContinue })
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: '开始体验' }))

    const fallbackLink = await screen.findByRole('link', { name: '在新标签页打开预问诊' })
    expect(fallbackLink.getAttribute('href')).toBe(entryPath)
    expect(fallbackLink.getAttribute('target')).toBe('_blank')
    expect(fallbackLink.getAttribute('rel')).toBe('noopener noreferrer')
    expect(fallbackLink.hasAttribute('data-agent-secret')).toBe(true)
    expect(onContinue).not.toHaveBeenCalled()

    // 阻止 jsdom 尝试真实跳转并验证点击后清理提示并进入医生站
    fallbackLink.addEventListener('click', event => event.preventDefault())
    await user.click(fallbackLink)
    expect(onContinue).toHaveBeenCalledWith('case-blocked')
    expect(screen.queryByRole('link', { name: '在新标签页打开预问诊' })).toBeNull()
    openSpy.mockRestore()
  })

  it('注入 onNavigate 时委托调用方打开预问诊并继续保留原页', async () => {
    const entryPath = `/p/previsit#${'c'.repeat(43)}`
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname.endsWith('/golden-pack/active') || url.pathname.endsWith('/golden-pack/unfinished')) return Response.json([])
      if (url.pathname.endsWith('/golden-pack/prepare') && init?.method === 'POST') {
        return Response.json({
          auditId: 'audit-nav',
          requestId: 'req-nav',
          warnings: [],
          effects: [],
          data: {
            packageId: 'chest-outpatient-ai-previsit-human',
            packageVersion: '2026-12-15.r1',
            name: '冠心病门诊评估',
            nameEn: 'Coronary outpatient assessment',
            readyCount: 1,
            totalCount: 1,
            cases: [{
              draftId: 'chest-a',
              title: '劳力性胸闷三周伴外院资料',
              titleEn: 'Exertional chest tightness',
              recommendedEntry: 'outpatient',
              profileId: 'prof-1',
              sourceHash: 'a'.repeat(64),
              case: null,
            }],
            handoff: {
              stage: 'doctor',
              outpatientCaseId: 'case-nav',
              registrationId: 'reg-nav',
              encounterId: 'enc-nav',
              patientEntryPath: entryPath,
            },
          },
        })
      }
      return Response.json({})
    }))

    const openSpy = vi.spyOn(window, 'open')
    const onNavigate = vi.fn()
    const onContinue = vi.fn()
    renderEntry({ onNavigate, onContinue })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '开始体验' }))

    await waitFor(() => expect(onNavigate).toHaveBeenCalledWith(entryPath))
    await waitFor(() => expect(onContinue).toHaveBeenCalledWith('case-nav'))
    expect(openSpy).not.toHaveBeenCalled()
    openSpy.mockRestore()
  })

  it('DR-11 重新开始且选择亲自体验预问诊时，同样通过同步预开新标签页打开 /p/previsit 并保留原页', async () => {
    const activeRun = exampleRun()
    const entryPath = `/p/previsit#${'d'.repeat(43)}`
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname.endsWith('/golden-pack/active')) return Response.json([activeRun])
      if (url.pathname.endsWith('/golden-pack/prepare') && init?.method === 'POST') {
        return Response.json({
          auditId: 'audit-restart-human',
          requestId: 'req-restart-human',
          warnings: [],
          effects: [],
          data: {
            packageId: 'chest-outpatient-ai-previsit-human',
            packageVersion: '2026-12-15.r1',
            name: '心血管内科门诊评估',
            nameEn: 'Cardiology outpatient assessment',
            readyCount: 1,
            totalCount: 1,
            cases: [{
              draftId: 'chest-b',
              title: '间断活动后胸闷两周伴外院资料',
              titleEn: 'Intermittent chest tightness',
              recommendedEntry: 'outpatient',
              profileId: 'prof-b3',
              sourceHash: 'd'.repeat(64),
              case: null,
            }],
            handoff: {
              stage: 'doctor',
              outpatientCaseId: 'outpatient-case-b4',
              registrationId: 'reg-b4',
              encounterId: 'enc-b4',
              patientEntryPath: entryPath,
            },
          },
        })
      }
      return Response.json({})
    }))

    const placeholderTab = {
      closed: false,
      opener: window as Window | null,
      location: { replace: vi.fn() },
      focus: vi.fn(),
      close: vi.fn(function (this: { closed: boolean }) { this.closed = true }),
    }
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(placeholderTab as unknown as Window)
    const onContinue = vi.fn()
    renderEntry({ onContinue })
    const user = userEvent.setup()

    const caseBButton = await screen.findByRole('button', { name: /病例二/ })
    await waitFor(() => expect(caseBButton.textContent).toContain('进行中'))
    await user.click(caseBButton)
    await user.click(await screen.findByRole('button', { name: '重新开始' }))
    await user.click(await screen.findByRole('button', { name: '结束并重新开始' }))

    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(openSpy).toHaveBeenCalledWith('about:blank', '_blank')
    expect(placeholderTab.opener).toBeNull()
    const expectedUrl = new URL(entryPath, window.location.origin).href
    await waitFor(() => expect(placeholderTab.location.replace).toHaveBeenCalledWith(expectedUrl))
    await waitFor(() => expect(onContinue).toHaveBeenCalledWith('outpatient-case-b4'))
    openSpy.mockRestore()
  })

  it('prepare 尚未返回前组件已卸载时，关闭预开空白页且请求返回后不再重新弹窗或触发 onContinue', async () => {
    const entryPath = `/p/previsit#${'e'.repeat(43)}`
    let releasePrepare!: () => void
    const prepareGate = new Promise<void>(resolve => { releasePrepare = resolve })
    let prepareResolved = false
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname.endsWith('/golden-pack/active') || url.pathname.endsWith('/golden-pack/unfinished')) return Response.json([])
      if (url.pathname.endsWith('/golden-pack/prepare') && init?.method === 'POST') {
        await prepareGate
        prepareResolved = true
        return Response.json({
          auditId: 'audit-unmount',
          requestId: 'req-unmount',
          warnings: [],
          effects: [],
          data: {
            packageId: 'chest-outpatient-ai-previsit-human',
            packageVersion: '2026-12-15.r1',
            name: '冠心病门诊评估',
            nameEn: 'Coronary outpatient assessment',
            readyCount: 1,
            totalCount: 1,
            cases: [{
              draftId: 'chest-a',
              title: '劳力性胸闷三周伴外院资料',
              titleEn: 'Exertional chest tightness',
              recommendedEntry: 'outpatient',
              profileId: 'prof-1',
              sourceHash: 'a'.repeat(64),
              case: null,
            }],
            handoff: {
              stage: 'doctor',
              outpatientCaseId: 'case-unmount',
              registrationId: 'reg-unmount',
              encounterId: 'enc-unmount',
              patientEntryPath: entryPath,
            },
          },
        })
      }
      return Response.json({})
    }))

    const placeholderTab = {
      closed: false,
      opener: window as Window | null,
      location: { replace: vi.fn() },
      focus: vi.fn(),
      close: vi.fn(function (this: { closed: boolean }) { this.closed = true }),
    }
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(placeholderTab as unknown as Window)
    const onContinue = vi.fn()
    const { unmount } = renderEntry({ onContinue })
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: '开始体验' }))
    expect(openSpy).toHaveBeenCalledTimes(1)

    // 请求尚在进行时卸载组件：关闭占位页
    unmount()
    expect(placeholderTab.close).toHaveBeenCalledTimes(1)

    // 后端随后返回：不得再次 window.open、不得跳转旧页、不得触发 onContinue
    releasePrepare()
    await waitFor(() => expect(prepareResolved).toBe(true))
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(placeholderTab.location.replace).not.toHaveBeenCalled()
    expect(onContinue).not.toHaveBeenCalled()
    openSpy.mockRestore()
  })

  it('previsitMode 为 ai 时进入医生站并展示后台预问诊状态', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname.endsWith('/golden-pack/active') || url.pathname.endsWith('/golden-pack/unfinished')) return Response.json([])
      if (url.pathname.endsWith('/golden-pack/prepare') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { input: { selection: { previsitMode: string } } }
        expect(body.input.selection.previsitMode).toBe('ai')
        return Response.json({
          auditId: 'audit-2',
          requestId: 'req-2',
          warnings: [],
          effects: [],
          data: {
            packageId: 'chest-outpatient-ai',
            packageVersion: '2026-12-15.r1',
            name: '冠心病门诊评估',
            nameEn: 'Coronary outpatient assessment',
            readyCount: 1,
            totalCount: 1,
            cases: [{
              draftId: 'chest-a',
              title: '劳力性胸闷三周伴外院资料',
              titleEn: 'Exertional chest tightness',
              recommendedEntry: 'outpatient',
              profileId: 'prof-1',
              sourceHash: 'a'.repeat(64),
              case: null,
            }],
            handoff: {
              stage: 'doctor',
              outpatientCaseId: 'case-ai-1',
              registrationId: 'reg-ai-1',
              encounterId: 'enc-ai-1',
            },
          },
        })
      }
      return Response.json({
        packageId: 'chest-outpatient-ai',
        packageVersion: '2026-12-15.r1',
        name: '冠心病门诊评估',
        nameEn: 'Coronary outpatient assessment',
        readyCount: 1,
        totalCount: 1,
        cases: [{
          draftId: 'chest-a',
          title: '劳力性胸闷三周伴外院资料',
          titleEn: 'Exertional chest tightness',
          recommendedEntry: 'outpatient',
          profileId: 'prof-1',
          sourceHash: 'a'.repeat(64),
          case: null,
        }],
        handoff: { stage: 'doctor', outpatientCaseId: 'case-ai-1', registrationId: 'reg-ai-1', encounterId: 'enc-ai-1' },
      })
    }))

    const onNavigate = vi.fn()
    const onContinue = vi.fn()
    renderEntry({ onNavigate, onContinue })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'AI 自动完成预问诊' }))
    await user.click(screen.getByRole('button', { name: '开始体验' }))

    await waitFor(() => expect(onContinue).toHaveBeenCalledWith('case-ai-1'))
    expect(onNavigate).not.toHaveBeenCalled()
    expect(onContinue).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(/AI 后台预问诊已启动/)).toBeNull()
  })

  it('DR-11 再次选择已有进行中体验的病例时弹出“继续上次 / 重新开始”，点击继续上次直接进入原病例', async () => {
    const activeRun = exampleRun()
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname.endsWith('/golden-pack/active')) return Response.json([activeRun])
      if (url.pathname.endsWith('/golden-pack/unfinished')) return Response.json([activeRun.selection])
      return Response.json({})
    })
    vi.stubGlobal('fetch', fetchMock)

    const onContinue = vi.fn()
    renderEntry({ onContinue })
    const user = userEvent.setup()

    const caseBButton = await screen.findByRole('button', { name: /病例二/ })
    await waitFor(() => expect(caseBButton.textContent).toContain('进行中'))
    await user.click(caseBButton)

    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).toContain('林婉清 · 间断活动后胸闷两周')
    expect(dialog.textContent).toContain('进行中')
    expect(dialog.textContent).toContain('已接诊')
    expect(dialog.textContent).toContain('报告回传 3 份')
    expect(screen.getByRole('button', { name: '重新开始' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '继续上次' }))

    expect(onContinue).toHaveBeenCalledWith('outpatient-case-b1')
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/golden-pack/prepare'))).toBe(false)
  })

  it('DR-11 存在未完成事项时点重新开始先列出未完成事项并要求确认，点结束并重新开始才带 confirmPending 重开', async () => {
    const activeRun = {
      draftId: 'chest-b',
      caseId: 'syn-case-b1',
      patientName: '林婉清',
      caseTitle: '间断活动后胸闷两周',
      selection: {
        draftId: 'chest-b',
        version: '2026-12-15.r1',
        runId: '22222222-2222-4222-8222-222222222222',
        previsitMode: 'ai',
        participation: 'ai',
        handoff: 'automatic',
      },
      stage: 'diagnostics',
      startedAt: '2026-12-16T09:12:00+08:00',
      encounterStatus: 'in-progress',
      reportedCount: 3,
      outpatientCaseId: 'outpatient-case-b1',
      registrationId: 'reg-b1',
      encounterId: 'enc-b1',
      pendingItems: [
        { kind: 'clinical-document', title: '门诊病历第 2 版', statusLabel: '未签署' },
        { kind: 'investigation', title: '血脂四项', statusLabel: '检验中' },
      ],
    }
    const prepareBodies: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname.endsWith('/golden-pack/active')) return Response.json([activeRun])
      if (url.pathname.endsWith('/golden-pack/unfinished')) return Response.json([activeRun.selection])
      if (url.pathname.endsWith('/golden-pack/prepare') && init?.method === 'POST') {
        prepareBodies.push(JSON.parse(String(init.body)))
        return Response.json({
          auditId: 'audit-restart',
          requestId: 'req-restart',
          warnings: [],
          effects: [],
          data: {
            packageId: 'chest-outpatient-ai',
            packageVersion: '2026-12-15.r1',
            name: '心血管内科门诊评估',
            nameEn: 'Cardiology outpatient assessment',
            readyCount: 1,
            totalCount: 1,
            cases: [{
              draftId: 'chest-b',
              title: '间断活动后胸闷两周伴外院资料',
              titleEn: 'Intermittent chest tightness',
              recommendedEntry: 'outpatient',
              profileId: 'prof-b2',
              sourceHash: 'b'.repeat(64),
              case: null,
            }],
            handoff: {
              stage: 'doctor',
              outpatientCaseId: 'outpatient-case-b2',
              registrationId: 'reg-b2',
              encounterId: 'enc-b2',
            },
          },
        })
      }
      return Response.json({})
    }))

    const onContinue = vi.fn()
    renderEntry({ onContinue })
    const user = userEvent.setup()

    const caseBButton = await screen.findByRole('button', { name: /病例二/ })
    await waitFor(() => expect(caseBButton.textContent).toContain('进行中'))
    await user.click(screen.getByRole('button', { name: 'AI 自动完成预问诊' }))
    await user.click(screen.getByRole('button', { name: '真人面对面' }))
    await user.click(caseBButton)
    await user.click(await screen.findByRole('button', { name: '重新开始' }))

    const confirmDialog = await screen.findByRole('dialog')
    expect(confirmDialog.textContent).toContain('重新开始林婉清')
    expect(confirmDialog.textContent).toContain('这次体验还有未完成事项')
    expect(confirmDialog.textContent).toContain('门诊病历第 2 版')
    expect(confirmDialog.textContent).toContain('未签署')
    expect(confirmDialog.textContent).toContain('血脂四项')
    expect(confirmDialog.textContent).toContain('检验中')
    expect(prepareBodies).toHaveLength(0)

    await user.click(screen.getByRole('button', { name: '结束并重新开始' }))
    await waitFor(() => expect(prepareBodies).toHaveLength(1))
    expect(prepareBodies[0]).toMatchObject({
      input: {
        journey: 'coronary-outpatient',
        restart: true,
        confirmPending: true,
        selection: { draftId: 'chest-b', previsitMode: 'ai', participation: 'human', handoff: 'automatic' },
      },
    })
    await waitFor(() => expect(onContinue).toHaveBeenCalledWith('outpatient-case-b2'))
  })

  it('DR-11 无未完成事项时点重新开始单独确认重开且不提示未完成事项', async () => {
    const activeRun = {
      draftId: 'chest-b',
      caseId: 'syn-case-b1',
      patientName: '林婉清',
      caseTitle: '间断活动后胸闷两周',
      selection: {
        draftId: 'chest-b',
        version: '2026-12-15.r1',
        runId: '33333333-3333-4333-8333-333333333333',
        previsitMode: 'ai',
        participation: 'ai',
        handoff: 'manual',
      },
      stage: 'doctor',
      startedAt: '2026-12-16T09:12:00+08:00',
      encounterStatus: 'awaiting-doctor',
      reportedCount: 0,
      outpatientCaseId: 'outpatient-case-b1',
      registrationId: 'reg-b1',
      encounterId: 'enc-b1',
      pendingItems: [],
    }
    const prepareBodies: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname.endsWith('/golden-pack/active')) return Response.json([activeRun])
      if (url.pathname.endsWith('/golden-pack/prepare') && init?.method === 'POST') {
        prepareBodies.push(JSON.parse(String(init.body)))
        return Response.json({
          auditId: 'audit-restart-clean',
          requestId: 'req-restart-clean',
          warnings: [],
          effects: [],
          data: {
            packageId: 'chest-outpatient-ai',
            packageVersion: '2026-12-15.r1',
            name: '心血管内科门诊评估',
            nameEn: 'Cardiology outpatient assessment',
            readyCount: 1,
            totalCount: 1,
            cases: [{
              draftId: 'chest-b',
              title: '间断活动后胸闷两周伴外院资料',
              titleEn: 'Intermittent chest tightness',
              recommendedEntry: 'outpatient',
              profileId: 'prof-b2',
              sourceHash: 'b'.repeat(64),
              case: null,
            }],
            handoff: {
              stage: 'doctor',
              outpatientCaseId: 'outpatient-case-b3',
              registrationId: 'reg-b3',
              encounterId: 'enc-b3',
            },
          },
        })
      }
      return Response.json({})
    }))

    const onContinue = vi.fn()
    renderEntry({ onContinue })
    const user = userEvent.setup()

    const caseBButton = await screen.findByRole('button', { name: /病例二/ })
    await waitFor(() => expect(caseBButton.textContent).toContain('进行中'))
    await user.click(screen.getByRole('button', { name: 'AI 自动完成预问诊' }))
    await user.click(caseBButton)
    await user.click(await screen.findByRole('button', { name: '重新开始' }))
    await screen.findByRole('button', { name: '结束并重新开始' })
    expect(prepareBodies).toHaveLength(0)
    expect(screen.queryByText('这次体验还有未完成事项')).toBeNull()
    await user.click(screen.getByRole('button', { name: '结束并重新开始' }))

    await waitFor(() => expect(prepareBodies).toHaveLength(1))
    expect(prepareBodies[0]).toMatchObject({
      input: {
        journey: 'coronary-outpatient',
        restart: true,
        selection: { draftId: 'chest-b', previsitMode: 'ai', participation: 'ai', handoff: 'automatic' },
      },
    })
    expect((prepareBodies[0] as { input: { confirmPending?: boolean } }).input.confirmPending).toBeUndefined()
    await waitFor(() => expect(onContinue).toHaveBeenCalledWith('outpatient-case-b3'))
  })
})

it('旧库冲突列出所有活动轮次及待办，选择后只提交归档，不新增挂号', async () => {
  const first = exampleRun()
  const second = {
    ...first, caseId: 'syn-case-b2', encounterStatus: 'awaiting-doctor', outpatientCaseId: 'outpatient-case-b2',
    selection: { ...first.selection, runId: '22222222-2222-4222-8222-222222222222' },
    pendingItems: [{ kind: 'clinical-document', title: '门诊病历第 2 版', statusLabel: '未签署' }],
  }
  const writes: unknown[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname.endsWith('/golden-pack/active')) return Response.json([first, second])
    if (init?.method === 'POST') writes.push([url.pathname, JSON.parse(String(init.body))])
    return Response.json({})
  })
  renderEntry()
  const user = userEvent.setup()
  const dialog = await screen.findByRole('dialog')
  expect(dialog.textContent).toContain('已接诊')
  expect(dialog.textContent).toContain('待接诊')
  expect(dialog.textContent).toContain('门诊病历第 2 版 · 未签署')
  const keep = screen.getAllByRole('button', { name: '保留此轮并归档其余体验' })
  expect(keep).toHaveLength(2)
  expect(writes).toEqual([])
  await user.click(keep[0]!)
  await waitFor(() => expect(writes).toEqual([['/api/sim/v1/synthetic-cases/golden-pack/end', {
    input: { selection: first.selection, expectedEpoch: 'epoch-1', archiveOtherCaseIds: [second.caseId], confirmPending: true },
  }]]))
})
