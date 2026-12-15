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

describe('GoldenCaseEntry', () => {
  it('仅呈现 2 张干净中性的冠心病黄金案例卡片，无病例 3、无支付故障开关、无答案泄漏标签，保留 previsitMode 默认亲自体验预问诊', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname.endsWith('/golden-pack/unfinished')) return Response.json([])
      return Response.json({})
    }))

    const { container } = renderEntry()
    const caseGroup = await screen.findByRole('group', { name: '病例' })
    const caseButtons = caseGroup.querySelectorAll('button')
    expect(caseButtons).toHaveLength(2)

    const allText = container.textContent ?? ''
    expect(allText).not.toMatch(/病例\s*3|病例三|支付故障|主例|对照|阳性|阴性|显著狭窄|重度狭窄|未见明显狭窄/)

    const humanPrevisitBtn = screen.getByRole('button', { name: /亲自体验预问诊/ })
    const aiPrevisitBtn = screen.getByRole('button', { name: 'AI 自动完成预问诊' })
    expect(humanPrevisitBtn.getAttribute('aria-pressed')).toBe('true')
    expect(aiPrevisitBtn.getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByRole('group', { name: '诊中患者方式' })).toBeTruthy()
    expect(screen.getByRole('group', { name: '岗位办理' })).toBeTruthy()
  })

  it('previsitMode 为 human 且后端返回患者入口链接时，使用顶层页面导航跳转进入 /p/previsit（无 iframe）', async () => {
    const entryPath = `/p/previsit#${'a'.repeat(43)}`
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname.endsWith('/golden-pack/unfinished')) return Response.json([])
      if (url.pathname.endsWith('/golden-pack/prepare') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { input: { selection: { previsitMode: string } } }
        expect(body.input.selection.previsitMode).toBe('human')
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

    const onNavigate = vi.fn()
    const onContinue = vi.fn()
    const { container } = renderEntry({ onNavigate, onContinue })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: '开始体验' }))

    await waitFor(() => expect(onNavigate).toHaveBeenCalledWith(entryPath))
    expect(onContinue).not.toHaveBeenCalled()
    expect(container.querySelector('iframe')).toBeNull()
  })

  it('previsitMode 为 ai 时进入医生站并展示后台预问诊状态', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname.endsWith('/golden-pack/unfinished')) return Response.json([])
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
    expect(await screen.findByText(/AI 后台预问诊已完成/)).toBeTruthy()
  })
})
