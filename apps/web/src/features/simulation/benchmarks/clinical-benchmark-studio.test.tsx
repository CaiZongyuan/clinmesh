// @vitest-environment jsdom
import {
  clinicalBenchmarkRunSchema,
  skillRegressionPatchSchema,
  type ClinicalBenchmarkRun,
  type SkillRegressionPatch,
} from '@clinmesh/contracts/clinical-benchmark'
import type { SessionContext } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { clinicalBenchmarkKeys } from './api.ts'
import { ClinicalBenchmarkStudio } from './ClinicalBenchmarkStudio.tsx'

const adminSession: SessionContext = {
  user: { id: 'admin-1', name: '系统管理员', email: 'admin@demo.clinmesh.local' },
  availableRoles: [],
  actor: {
    actorId: 'actor-admin',
    epoch: 'epoch-1',
    workspaceId: 'workspace-demo',
    scenarioRunId: 'scenario-run-1',
    roleCode: 'administrator',
    practitionerRoleId: 'pr-admin',
    practitionerId: 'prac-admin',
    organizationId: 'org-demo',
    locationId: 'loc-demo',
  },
}

const doctorSession: SessionContext = {
  ...adminSession,
  user: { id: 'doc-1', name: '门诊医生', email: 'doctor@demo.clinmesh.local' },
  actor: {
    ...adminSession.actor,
    actorId: 'actor-doctor',
    roleCode: 'outpatient-doctor',
  },
}

const activeClients: QueryClient[] = []

afterEach(() => {
  cleanup()
  activeClients.splice(0).forEach(client => client.clear())
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function buildSampleRun(id = 'bench-run-1', title = '三组无头临床协作基准评测 #1'): ClinicalBenchmarkRun {
  return clinicalBenchmarkRunSchema.parse({
    id,
    workspaceId: 'workspace-demo',
    title,
    description: '基于 3 份冻结 Case Pack 执行三组无头对照',
    frozenCasePackRefs: [
      { packId: 'frozen-bench-acute-chest-workup', version: '1.0.0' },
      { packId: 'frozen-bench-metabolic-renal-followup', version: '1.0.0' },
    ],
    status: 'completed',
    armResults: [
      {
        arm: 'doctor-only',
        caseCount: 2,
        completionRate: 0.8,
        omissionRate: 0.2,
        unnecessaryActionRate: 0.1,
        meanDurationSeconds: 450,
        meanHumanEditRatio: 0,
        safetyViolationCount: 0,
        zeroSafetyViolations: true,
        agentOutputScoreMean: null,
        perCaseResults: [],
      },
      {
        arm: 'doctor-plus-agent',
        caseCount: 2,
        completionRate: 0.95,
        omissionRate: 0.05,
        unnecessaryActionRate: 0,
        meanDurationSeconds: 260,
        meanHumanEditRatio: 0.14,
        safetyViolationCount: 0,
        zeroSafetyViolations: true,
        agentOutputScoreMean: 93.5,
        perCaseResults: [],
      },
      {
        arm: 'agent-only',
        caseCount: 2,
        completionRate: 0.85,
        omissionRate: 0.15,
        unnecessaryActionRate: 0.2,
        meanDurationSeconds: 55,
        meanHumanEditRatio: 0,
        safetyViolationCount: 0,
        zeroSafetyViolations: true,
        agentOutputScoreMean: 84,
        perCaseResults: [],
      },
    ],
    comparisonSummary: {
      doctorPlusAgentVsDoctorOnly: {
        completionRateDelta: 0.15,
        omissionRateDelta: -0.15,
        unnecessaryActionRateDelta: -0.1,
        meanDurationSecondsDelta: -190,
        meanHumanEditRatioDelta: 0.14,
        safetyViolationCountDelta: 0,
      },
      doctorPlusAgentVsAgentOnly: {
        completionRateDelta: 0.1,
        omissionRateDelta: -0.1,
        unnecessaryActionRateDelta: -0.2,
        meanDurationSecondsDelta: 205,
        meanHumanEditRatioDelta: 0.14,
        safetyViolationCountDelta: 0,
      },
      allArmsZeroSafetyViolations: true,
      bestCompletionArm: 'doctor-plus-agent',
    },
    createdBy: 'actor-admin',
    createdAt: '2026-12-06T09:00:00.000Z',
  })
}

function setupMockApi(
  initialRuns: ClinicalBenchmarkRun[] = [],
  initialPatches: SkillRegressionPatch[] = [],
) {
  const runs = [...initialRuns]
  const patches = [...initialPatches]
  const calls: Array<{ method: string; path: string; body?: unknown }> = []

  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })

  vi.stubGlobal('fetch', vi.fn(async (rawUrl: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(rawUrl), 'http://localhost')
    const method = init?.method ?? 'GET'
    const parsedBody = typeof init?.body === 'string' && init.body.length > 0
      ? (JSON.parse(init.body) as Record<string, unknown>)
      : undefined
    calls.push({ method, path: url.pathname, ...(parsedBody !== undefined ? { body: parsedBody } : {}) })

    const json = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json' },
    })

    if (method === 'GET' && url.pathname === '/api/sim/v1/benchmarks/runs') {
      return json({ items: runs, total: runs.length })
    }
    if (method === 'POST' && url.pathname === '/api/sim/v1/benchmarks/runs') {
      const next = buildSampleRun(`bench-run-${runs.length + 1}`, String(parsedBody?.title ?? '新评测'))
      runs.unshift(next)
      return json(next, 201)
    }
    if (method === 'GET' && url.pathname === '/api/sim/v1/benchmarks/patches') {
      return json({ items: patches, total: patches.length })
    }
    if (method === 'POST' && url.pathname === '/api/sim/v1/benchmarks/patches') {
      const created = skillRegressionPatchSchema.parse({
        id: `skill-patch-${patches.length + 1}`,
        workspaceId: 'workspace-demo',
        title: String(parsedBody?.title ?? '未命名补丁'),
        targetKind: parsedBody?.targetKind ?? 'prompt-guidance',
        targetPath: String(parsedBody?.targetPath ?? 'apps/cli/skills/test/SKILL.md'),
        patchSummary: String(parsedBody?.patchSummary ?? 'summary'),
        patchDiff: String(parsedBody?.patchDiff ?? '+ diff'),
        baselineRunId: String(parsedBody?.baselineRunId ?? runs[0]?.id ?? 'bench-run-1'),
        regressionStatus: 'pending',
        approvalStatus: 'draft',
        createdBy: 'actor-admin',
        createdAt: '2026-12-06T09:10:00.000Z',
        updatedAt: '2026-12-06T09:10:00.000Z',
      })
      patches.unshift(created)
      return json(created, 201)
    }

    const examMatch = /^\/api\/sim\/v1\/benchmarks\/patches\/([^/]+)\/regression-exam$/.exec(url.pathname)
    if (method === 'POST' && examMatch !== null) {
      const patchId = decodeURIComponent(examMatch[1]!)
      const idx = patches.findIndex(p => p.id === patchId)
      const regRun = buildSampleRun(`bench-reg-${runs.length + 1}`, '回归考卷运行')
      runs.unshift(regRun)
      const updated = skillRegressionPatchSchema.parse({
        ...patches[idx]!,
        regressionRunId: regRun.id,
        regressionStatus: 'passed',
        regressionReport: {
          passed: true,
          completionDelta: 0.05,
          omissionDelta: -0.05,
          unnecessaryActionDelta: 0,
          safetyViolationCount: 0,
          zeroSafetyViolations: true,
          blockingReasons: [],
        },
        approvalStatus: 'awaiting-human-approval',
        updatedAt: '2026-12-06T09:15:00.000Z',
      })
      patches[idx] = updated
      return json({ patch: updated, regressionRun: regRun }, 200)
    }

    const approveMatch = /^\/api\/sim\/v1\/benchmarks\/patches\/([^/]+)\/approve$/.exec(url.pathname)
    if (method === 'POST' && approveMatch !== null) {
      const patchId = decodeURIComponent(approveMatch[1]!)
      const idx = patches.findIndex(p => p.id === patchId)
      const updated = skillRegressionPatchSchema.parse({
        ...patches[idx]!,
        approvalStatus: parsedBody?.decision === 'rejected' ? 'rejected' : 'approved',
        approvedByActorId: 'actor-admin',
        approvalNote: String(parsedBody?.approvalNote ?? '已审批'),
        approvedAt: '2026-12-06T09:20:00.000Z',
        updatedAt: '2026-12-06T09:20:00.000Z',
      })
      patches[idx] = updated
      return json(updated, 200)
    }

    return json({ error: { code: 'NOT_FOUND', message: 'Not found' } }, 404)
  }))

  return { calls }
}

function renderStudio(session: SessionContext = adminSession) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  activeClients.push(client)
  return render(
    <QueryClientProvider client={client}>
      <ClinicalBenchmarkStudio locale="zh-CN" session={session} />
    </QueryClientProvider>,
  )
}

describe('ClinicalBenchmarkStudio', () => {
  it('runs 3-arm headless benchmark, renders side-by-side metrics & deltas, proposes a Skill patch, runs regression exam, and enforces human approval gate', async () => {
    const { calls } = setupMockApi()
    const user = userEvent.setup()

    renderStudio(adminSession)

    // 1. Empty state initially -> click one-click 3-arm headless benchmark button (marked data-agent-confirm)
    const runBtn = await screen.findByRole('button', { name: '运行三组无头基准评测' })
    expect(runBtn.hasAttribute('data-agent-confirm')).toBe(true)
    await user.click(runBtn)

    // 2. Verify all 3 arms, metrics, and zero-violation badges render
    await waitFor(() => {
      expect(screen.getAllByText('医生独立 (Doctor-only)').length).toBeGreaterThanOrEqual(1)
      expect(screen.getAllByText('医生+助手 (Doctor+Agent)').length).toBeGreaterThanOrEqual(1)
      expect(screen.getAllByText('Agent 独立 (Agent-only)').length).toBeGreaterThanOrEqual(1)
    })
    expect(screen.getAllByText('95.0%').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('93.5 / 100').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('零违规').length).toBeGreaterThanOrEqual(3)
    expect(screen.getByText('+15.0%')).toBeTruthy()
    expect(screen.getByText('-190.0 秒')).toBeTruthy()

    // 3. Switch to Skill Patches & Regression tab
    await user.click(screen.getByRole('tab', { name: /Skill 补丁与回归审批/ }))
    expect(await screen.findByText(/物理不可变红线域/)).toBeTruthy()
    expect(screen.getByText(/clinical-safety-redline/)).toBeTruthy()
    expect(screen.getByText(/case-truth-isolation/)).toBeTruthy()
    expect(screen.getByText(/scoring-rubric/)).toBeTruthy()

    // 4. Propose a new Skill patch (verifying allowlisted default path & substantive default diff)
    const targetPathInput = screen.getByLabelText('目标相对路径') as HTMLInputElement
    expect(targetPathInput.value).toBe('apps/cli/skills/clinmesh-outpatient/SKILL.md')
    const diffTextarea = screen.getByLabelText('补丁 Diff 内容') as HTMLTextAreaElement
    expect(diffTextarea.value.length).toBeGreaterThan(10)

    await user.type(screen.getByLabelText('补丁标题'), '门诊胸痛结构化宣教引导')
    await user.type(screen.getByLabelText('改动摘要'), '提升复诊计划与危险分层记录完成率')
    await user.clear(diffTextarea)
    await user.type(diffTextarea, '+ 在起草门诊病历时补全随访复查条目')
    await user.click(screen.getByRole('button', { name: '提交 Skill 补丁' }))

    // 5. Patch appears in pending/draft state; human approval buttons MUST be disabled before regression exam!
    expect(await screen.findByText('门诊胸痛结构化宣教引导')).toBeTruthy()
    const approveBtnBefore = screen.getByRole('button', { name: '批准升级' })
    const rejectBtnBefore = screen.getByRole('button', { name: '驳回' })
    const regressionBtn = screen.getByTestId('run-regression-btn-skill-patch-1')
    expect(regressionBtn.hasAttribute('data-agent-confirm')).toBe(true)
    expect(approveBtnBefore.hasAttribute('data-agent-confirm')).toBe(true)
    expect(rejectBtnBefore.hasAttribute('data-agent-confirm')).toBe(true)
    expect(approveBtnBefore.hasAttribute('disabled')).toBe(true)
    expect(rejectBtnBefore.hasAttribute('disabled')).toBe(true)

    // 6. Run regression exam -> transitions to awaiting-human-approval (NOT auto-approved) and unlocks approval buttons!
    await user.click(regressionBtn)
    await waitFor(() => {
      expect(screen.getByText('待人工审批')).toBeTruthy()
      expect(screen.getByText('回归通过')).toBeTruthy()
      expect(screen.getByRole('button', { name: '批准升级' }).hasAttribute('disabled')).toBe(false)
    })

    // 7. Human admin enters approval note and clicks 批准升级
    await user.type(
      screen.getByLabelText('审批备注 门诊胸痛结构化宣教引导'),
      '回归考卷零违规且完成率提升 +5%，人工批准升级。',
    )
    await user.click(screen.getByRole('button', { name: '批准升级' }))

    await waitFor(() => {
      expect(screen.getByText('已人工批准升级')).toBeTruthy()
      expect(screen.getByText(/审批人：actor-admin/)).toBeTruthy()
    })

    expect(calls.some(c => c.method === 'POST' && c.path === '/api/sim/v1/benchmarks/runs')).toBe(true)
    expect(calls.some(c => c.method === 'POST' && c.path === '/api/sim/v1/benchmarks/patches')).toBe(true)
    expect(calls.some(c => c.method === 'POST' && c.path.endsWith('/regression-exam'))).toBe(true)
    expect(calls.some(c => c.method === 'POST' && c.path.endsWith('/approve'))).toBe(true)
  })

  it('renders read-only benchmark view for non-admin clinical reviewers without mutation controls', async () => {
    setupMockApi([buildSampleRun()])

    renderStudio(doctorSession)

    expect(await screen.findByText('只读临床审阅模式（仅管理员可运行/审批）')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '运行三组无头基准评测' })).toBeNull()
    expect((await screen.findAllByText('医生+助手 (Doctor+Agent)')).length).toBeGreaterThanOrEqual(1)
  })

  it('scopes React Query keys by workspaceId and clears stale mutation error banners when a new action starts', async () => {
    expect(clinicalBenchmarkKeys.runs('ws-alpha')).toEqual(['clinical-benchmark-runs', 'ws-alpha'])
    expect(clinicalBenchmarkKeys.runs('ws-beta')).toEqual(['clinical-benchmark-runs', 'ws-beta'])
    expect(clinicalBenchmarkKeys.patches('ws-alpha')).toEqual(['clinical-benchmark-patches', 'ws-alpha'])
    expect(clinicalBenchmarkKeys.patches('ws-beta')).toEqual(['clinical-benchmark-patches', 'ws-beta'])

    const sampleRun = buildSampleRun()
    let failFirstPatchPost = true

    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    })
    vi.stubGlobal('fetch', vi.fn(async (rawUrl: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(rawUrl), 'http://localhost')
      const method = init?.method ?? 'GET'
      const json = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), {
        status,
        headers: { 'content-type': 'application/json' },
      })

      if (method === 'GET' && url.pathname === '/api/sim/v1/benchmarks/runs') {
        return json({ items: [sampleRun], total: 1 })
      }
      if (method === 'GET' && url.pathname === '/api/sim/v1/benchmarks/patches') {
        return json({ items: [], total: 0 })
      }
      if (method === 'POST' && url.pathname === '/api/sim/v1/benchmarks/patches' && failFirstPatchPost) {
        failFirstPatchPost = false
        return json({
          error: {
            code: 'SKILL_PATCH_IMMUTABLE_BOUNDARY',
            message: '补丁目标触及不可变边界「clinical-safety-redline」，已硬阻断',
          },
        }, 403)
      }
      if (method === 'POST' && url.pathname === '/api/sim/v1/benchmarks/runs') {
        return json(buildSampleRun('bench-run-2', '三组无头临床协作基准评测 #2'), 201)
      }
      return json({ error: { code: 'NOT_FOUND', message: 'Not found' } }, 404)
    }))

    const user = userEvent.setup()
    renderStudio(adminSession)

    // Switch to patches tab and trigger a 403 boundary error
    await user.click(await screen.findByRole('tab', { name: /Skill 补丁与回归审批/ }))
    await user.type(screen.getByLabelText('补丁标题'), '越界测试补丁')
    await user.type(screen.getByLabelText('改动摘要'), '测试错误横幅')
    await user.click(screen.getByRole('button', { name: '提交 Skill 补丁' }))

    expect(await screen.findByText(/补丁目标触及不可变边界「clinical-safety-redline」/)).toBeTruthy()

    // Triggering a different mutation (running a new 3-arm benchmark) MUST reset the stale error banner!
    await user.click(screen.getByRole('button', { name: '运行三组无头基准评测' }))

    await waitFor(() => {
      expect(screen.queryByText(/补丁目标触及不可变边界「clinical-safety-redline」/)).toBeNull()
    })
  })
})
