// @vitest-environment jsdom
import type { SessionContext } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DiseaseGovernancePage } from './disease-governance-page.tsx'

const CHIEF_PHYSICIAN_SESSION: SessionContext = {
  actor: {
    actorId: 'actor-preview-doctor',
    epoch: 'epoch-1',
    locationId: 'location-clinic-cardio-3',
    organizationId: 'department-cardiology',
    practitionerId: 'practitioner-preview-doctor',
    practitionerRoleId: 'practitioner-role-preview-cardio-opd',
    roleCode: 'outpatient-doctor',
    scenarioRunId: 'scenario-run-1',
    workspaceId: 'workspace-demo',
  },
  availableRoles: [
    {
      code: 'administrator',
      id: 'practitioner-role-preview-admin',
      locationId: 'location-administrator',
      locationName: '专病管理后台',
      organizationId: 'organization-clinmesh',
      organizationName: '医务科 / 信息科',
      practitionerId: 'practitioner-preview-doctor',
      practitionerName: '林海',
    },
    {
      code: 'outpatient-doctor',
      id: 'practitioner-role-preview-cardio-opd',
      locationId: 'location-clinic-cardio-3',
      locationName: '门诊 3 诊室',
      organizationId: 'department-cardiology',
      organizationName: '心血管内科',
      practitionerId: 'practitioner-preview-doctor',
      practitionerName: '林海',
    },
  ],
  hospitalName: '安康市中心医院',
  previewMode: true,
  roleSelectedExplicitly: true,
  user: {
    email: 'linhai@demo.clinmesh.local',
    id: 'u-preview-1',
    name: '林海 主任医师',
  },
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Slice 4 (#674): DiseaseGovernancePage 3-tab management workbench', () => {
  it('supports safety overlay dry-run, admission exam fault injection, reversible guideline retraction, and audit trail', async () => {
    let retracted = false

    const guidelinesPayload = () => ({
      items: [{
        locator: 'p.58',
        packTitlesZh: ['糖尿病肾功能用药包'],
        passages: [{
          locator: 'PDF 物理第 58 页',
          text: 'eGFR < 30 mL/min/1.73m² 患者禁用二甲双胍，建议改用胰岛素等肾功能安全方案。',
        }],
        publisher: '中华医学会糖尿病学分会',
        retractedInPreview: retracted,
        sourceId: 'guide-sample-1',
        status: retracted ? 'retracted-preview' : 'active',
        title: '中国 2 型糖尿病防治指南（2024）',
        topicTitlesZh: ['2型糖尿病肾功能安全用药'],
        version: '2024',
      }],
      previewRetractionSupported: true,
    })

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      if (url.endsWith('/api/his/v1/catalogs/disease-packs')) {
        return Response.json({
          items: [{
            fingerprint: 'a'.repeat(64),
            id: 'pack-sample-1',
            packType: 'full',
            specialty: 'endocrinology',
            status: 'active',
            supportedTasks: ['medication-safety', 'workup'],
            titleEn: 'Sample Diabetes Pack',
            titleZh: '糖尿病肾功能用药包',
            version: '1.0.0',
          }],
        })
      }
      if (method === 'POST' && url.endsWith('/api/sim/v1/admin/governance/overlay-dry-run')) {
        const body = JSON.parse(String(init?.body)) as { mode: 'tighten' | 'relax'; packId: string }
        if (body.mode === 'tighten') {
          return Response.json({
            allowed: true,
            code: 'HOSPITAL_OVERLAY_VALID',
            detailZh: '三层合并引擎校验通过，新增 1 条本院收紧规则。',
            effectiveRedLineCount: 3,
            hospitalId: 'cn-renhe-preview',
            mode: 'tighten',
            packId: body.packId,
            packTitleZh: '糖尿病肾功能用药包',
            summaryZh: '本院安全收紧配置校验通过',
          })
        }
        return Response.json({
          allowed: false,
          code: 'HOSPITAL_OVERLAY_SAFETY_RELAXATION_FORBIDDEN',
          detailZh: '本院覆盖层严禁移除或放宽安全红线。',
          effectiveRedLineCount: 2,
          hospitalId: 'cn-renhe-preview',
          mode: 'relax',
          packId: body.packId,
          packTitleZh: '糖尿病肾功能用药包',
          summaryZh: '已拦截越权放松操作：规则只许收紧、不许放松',
        })
      }
      if (method === 'POST' && url.endsWith('/api/sim/v1/admin/governance/exam/run')) {
        const body = JSON.parse(String(init?.body)) as { simulateFaultyGuideline?: boolean }
        const fault = body.simulateFaultyGuideline === true
        return Response.json({
          blocksActivation: fault,
          executedAt: '2026-12-04T12:00:00+08:00',
          failedCount: fault ? 1 : 0,
          llmInvocationCount: 0,
          passedCount: 1,
          rows: [
            ...(fault ? [{
              categoryLabelZh: '失效/撤回指南引用拦截',
              detailZh: '模拟注入一条失效指南，L2 指南锚定层阻断上线。',
              id: 'fault-1',
              layerLabelZh: 'L2 指南锚定层',
              packId: 'pack-sample-1',
              packTitleZh: '糖尿病肾功能用药包',
              passed: false,
            }] : []),
            {
              categoryLabelZh: '安全红线拦截验证',
              detailZh: '红线阻断用例通过。',
              id: 'case-1',
              layerLabelZh: 'L5 临床安全红线层',
              packId: 'pack-sample-1',
              packTitleZh: '糖尿病肾功能用药包',
              passed: true,
            },
          ],
          simulatedFaultInjected: fault,
          summaryZh: fault ? '准入考试未通过，已禁止上线。' : '全部考核通过，允许院内启用。',
          totalCount: fault ? 2 : 1,
        })
      }
      if (url.endsWith('/api/sim/v1/admin/governance/guidelines')) {
        return Response.json(guidelinesPayload())
      }
      if (method === 'POST' && url.endsWith('/api/sim/v1/admin/governance/guidelines/simulate-retract')) {
        const body = JSON.parse(String(init?.body)) as { retracted: boolean }
        retracted = body.retracted
        return Response.json(guidelinesPayload())
      }
      if (url.includes('/api/sim/v1/admin/governance/audit-trail')) {
        return Response.json({
          epoch: 'epoch-1',
          items: [{
            actorCategory: 'clinician',
            actorLabelZh: '林海 主任医师',
            auditId: 'audit-1',
            operation: 'encounter.prescription.issue',
            operationLabelZh: '签发门诊处方（经红线安全校验）',
            outcome: 'failed',
            sequence: 12,
            timestamp: '2026-12-04T09:15:00+08:00',
          }],
          page: 1,
          pageSize: 25,
          total: 1,
          workspaceId: 'workspace-demo',
        })
      }
      return new Response('{}', { status: 404 })
    }))

    const client = new QueryClient({
      defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
    })
    const user = userEvent.setup()

    render(
      <QueryClientProvider client={client}>
        <DiseaseGovernancePage locale="zh-CN" session={CHIEF_PHYSICIAN_SESSION} />
      </QueryClientProvider>,
    )

    // Tab 1: 专病包列表 + 试调严通过 + 试放松拦截
    await screen.findByText('糖尿病肾功能用药包')
    await user.click(screen.getByTestId('gov-overlay-tighten-btn'))
    expect((await screen.findByTestId('gov-overlay-result')).textContent).toContain('校验结果：允许应用')

    await user.click(screen.getByTestId('gov-overlay-relax-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('gov-overlay-result').textContent).toContain('校验结果：安全红线硬拦截')
    })

    // Tab 2: 上线准入考试（正常通过 -> 勾选失效指南后拦截）
    await user.click(screen.getByTestId('gov-tab-exam'))
    await user.click(screen.getByTestId('gov-run-exam-btn'))
    expect((await screen.findByTestId('gov-exam-result')).textContent).toContain('全部通过，允许院内启用')

    await user.click(screen.getByTestId('gov-exam-inject-fault'))
    await user.click(screen.getByTestId('gov-run-exam-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('gov-exam-result').textContent).toContain('考试未通过，已禁止上线')
    })

    // Tab 3: 锁定指南核对原文 + 模拟撤回/恢复 + 脱敏留痕
    await user.click(screen.getByTestId('gov-tab-audit'))
    const guideRow = await screen.findByTestId('gov-guideline-row-guide-sample-1')
    expect(within(guideRow).getByText('生效中')).toBeTruthy()

    await user.click(screen.getByTestId('gov-guideline-inspect-guide-sample-1'))
    const drawer = await screen.findByTestId('gov-guideline-drawer')
    expect(within(drawer).getByText(/eGFR < 30/)).toBeTruthy()
    await user.keyboard('{Escape}')

    await user.click(screen.getByTestId('gov-guideline-retract-guide-sample-1'))
    await waitFor(() => {
      expect(within(screen.getByTestId('gov-guideline-row-guide-sample-1')).getByText('已模拟撤回')).toBeTruthy()
    })

    expect(screen.getByTestId('gov-audit-card').textContent).toContain('签发门诊处方（经红线安全校验）')
  })
})
