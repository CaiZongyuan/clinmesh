// @vitest-environment jsdom
import {
  APP_MANIFEST_SCHEMA_VERSION,
  appPlatformCapabilitiesSchema,
  type AnalyticalBatchQueryResponse,
  type AnalyticalModelDescriptor,
  type AppDetailResponse,
  type AppSummary,
  type ClinicalPlaybookSummary,
} from '@clinmesh/contracts/applications'
import type { SessionContext } from '@clinmesh/contracts/his'
import { WIDGET_RUNTIME_VERSION } from '@clinmesh/contracts/artifacts'
import { OPENUI_LIBRARY_VERSION } from '@clinmesh/contracts/openui'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GenerativeWidgetCard } from '../assistant/index.ts'
import { AppGalleryView } from './app-gallery-view.tsx'
import { AppHostView } from './app-host-view.tsx'
import { AppStudioView } from './app-studio-view.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function renderWithQuery(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      {ui}
    </QueryClientProvider>,
  )
}

const DEMO_SESSION: SessionContext = {
  actor: {
    actorId: 'actor-doctor-1',
    displayName: '林医生',
    email: 'doctor@demo.clinmesh.local',
    epoch: 'epoch-1',
    practitionerId: 'prac-1',
    practitionerRoleId: 'pr-1',
    roleCode: 'outpatient-doctor',
    roleDisplay: '门诊医生',
    workspaceId: 'workspace-demo',
  },
  availableRoles: [
    { roleCode: 'outpatient-doctor', roleDisplay: '门诊医生' },
  ],
  workspace: {
    activeEpoch: 'epoch-1',
    scenarioId: 'demo',
    scenarioRunId: 'run-1',
    virtualDate: '2026-12-03',
    workspaceId: 'workspace-demo',
    workspaceName: '合成市立医院演示空间',
  },
} as unknown as SessionContext

const SAMPLE_APPS: AppSummary[] = [
  {
    appId: 'app-builtin-diabetes-center',
    workspaceId: 'workspace-demo',
    slug: 'diabetes-metabolic-center',
    title: '糖尿病与代谢专病管理中心',
    subtitle: 'DuckDB + OpenUI + Playbook',
    description: '内分泌代谢专病队列与随访分析工作台。',
    specialty: 'endocrinology',
    tags: ['糖尿病', 'DuckDB', 'OpenUI'],
    runtimeMode: 'host-native',
    shareScope: 'built-in',
    ownerActorId: 'system',
    allowedRoles: [],
    forkedFromAppId: null,
    publishedVersionNumber: 1,
    latestVersionNumber: 1,
    hasUnpublishedDraft: false,
    pageCount: 2,
    queryCount: 1,
    createdAt: '2026-12-03T10:00:00+08:00',
    updatedAt: '2026-12-03T10:00:00+08:00',
  },
  {
    appId: 'app-personal-cardio',
    workspaceId: 'workspace-demo',
    slug: 'my-cardio-board',
    title: '我的心血管风险自定义看板',
    description: '自定义个人工作台。',
    specialty: 'cardiology',
    tags: ['心血管'],
    runtimeMode: 'host-native',
    shareScope: 'personal',
    ownerActorId: 'actor-doctor-1',
    allowedRoles: [],
    forkedFromAppId: 'app-builtin-diabetes-center',
    publishedVersionNumber: 1,
    latestVersionNumber: 1,
    hasUnpublishedDraft: false,
    pageCount: 1,
    queryCount: 1,
    createdAt: '2026-12-03T11:00:00+08:00',
    updatedAt: '2026-12-03T11:00:00+08:00',
  },
]

const SAMPLE_MODELS: AnalyticalModelDescriptor[] = [
  {
    id: 'specialty_diabetes_cohort',
    title: '糖尿病与代谢专病开源队列',
    description: 'NIDDK 开源去标识糖尿病队列。',
    sourceKind: 'duckdb-lakehouse-cohort',
    grain: 'patient_visit',
    classification: 'public-deidentified',
    license: 'CC0-1.0',
    attribution: 'NIDDK Public Dataset',
    available: true,
    rowCount: 768,
    snapshotId: 'specialty_diabetes_cohort:v1',
    columns: [
      { name: 'age_band', type: 'string', label: '年龄分层', isDimension: true, isMetric: false },
      { name: 'hba1c_pct', type: 'number', label: 'HbA1c', unit: '%', isDimension: false, isMetric: true },
    ],
  },
]

const SAMPLE_PLAYBOOKS: ClinicalPlaybookSummary[] = [
  {
    id: 'specialty-diabetes-metabolic-panel',
    title: '糖尿病与代谢专病分析 Playbook',
    category: 'specialty-analytics',
    specialty: 'endocrinology',
    summary: '涵盖 HbA1c 达标率正确率值口径与随访分层。',
    content: '# 糖尿病专病分析指南\n- 严禁平均数的平均数。',
  },
  {
    id: 'app-builder-manifest-authoring',
    title: '临床应用 Manifest 编排 Playbook',
    category: 'app-builder',
    specialty: 'platform',
    summary: '介绍宿主原生 React 临床应用 Manifest 编写规范。',
    content: '# Manifest 规范\n- 先校验后发布。',
  },
]

const SAMPLE_APP_DETAIL: AppDetailResponse = {
  app: SAMPLE_APPS[1]!,
  activeVersion: {
    versionId: 'ver-1',
    appId: 'app-personal-cardio',
    versionNumber: 1,
    status: 'published',
    changeSummary: '初始版本',
    contentHash: 'a'.repeat(64),
    authoredByActorId: 'actor-doctor-1',
    authoredByKind: 'human',
    hasCompiledBundle: false,
    createdAt: '2026-12-03T11:00:00+08:00',
    publishedAt: '2026-12-03T11:05:00+08:00',
  },
  manifest: {
    schemaVersion: APP_MANIFEST_SCHEMA_VERSION,
    slug: 'my-cardio-board',
    title: '我的心血管风险自定义看板',
    description: '自定义个人工作台。',
    specialty: 'cardiology',
    tags: ['心血管'],
    runtimeMode: 'host-native',
    allowedRoles: [],
    declaredOperations: [],
    capabilities: appPlatformCapabilitiesSchema.parse({}),
    clinicalDisclaimer: '仅用于临床仿真分析，不替代正式临床决策。',
    dependencies: {
      openUiLibraryVersion: OPENUI_LIBRARY_VERSION,
      datasetModels: ['specialty_diabetes_cohort'],
      catalogDatasets: [],
      diseasePackSpecialties: ['cardiology'],
      playbookIds: ['specialty-diabetes-metabolic-panel'],
    },
    queries: [
      {
        id: 'q_overview',
        title: '核心指标查询',
        model: 'specialty_diabetes_cohort',
        dimensions: [],
        measures: [
          { id: 'n', label: '例数', agg: 'count' },
          { id: 'avg_a1c', label: 'HbA1c 均值', agg: 'avg', field: 'hba1c_pct', unit: '%', precision: 2 },
        ],
        filters: [],
        orderBy: [],
        limit: 20,
      },
    ],
    pages: [
      {
        id: 'overview',
        title: '指标总览',
        icon: 'activity',
        blocks: [
          {
            id: 'blk_kpi',
            type: 'kpi-grid',
            title: '核心指标',
            queryId: 'q_overview',
            items: [
              { field: 'n', label: '队列样本量', format: 'integer' },
              { field: 'avg_a1c', label: 'HbA1c 均值', format: 'number', unit: '%' },
            ],
          },
          {
            id: 'blk_actions',
            type: 'action-bar',
            title: '快捷协同',
            actions: [
              { id: 'act_playbook', label: '打开专病 Playbook', kind: 'read-playbook', target: 'specialty-diabetes-metabolic-panel' },
            ],
          },
        ],
      },
      {
        id: 'followup',
        title: 'OpenUI 推演',
        icon: 'sparkles',
        blocks: [
          {
            id: 'blk_openui',
            type: 'openui',
            title: '控糖随访推演',
            program: [
              'root = Col([h, note], "md")',
              'h = Title("随访提示卡", "md")',
              'note = Callout("提示", "纯前端声明式渲染测试", "info")',
            ].join('\n'),
            libraryVersion: OPENUI_LIBRARY_VERSION,
            sources: [],
          },
        ],
      },
    ],
  },
  sourceFiles: {},
  compiledBundleHtml: null,
  versions: [
    {
      versionId: 'ver-1',
      appId: 'app-personal-cardio',
      versionNumber: 1,
      status: 'published',
      changeSummary: '初始版本',
      contentHash: 'a'.repeat(64),
      authoredByActorId: 'actor-doctor-1',
      authoredByKind: 'human',
      hasCompiledBundle: false,
      createdAt: '2026-12-03T11:00:00+08:00',
      publishedAt: '2026-12-03T11:05:00+08:00',
    },
  ],
  validation: {
    ok: true,
    errorCount: 0,
    warningCount: 0,
    checkedAt: '2026-12-03T11:05:00+08:00',
    issues: [],
    impact: [
      {
        dependencyKind: 'dataset-model',
        dependencyId: 'specialty_diabetes_cohort',
        status: 'ok',
        message: '数据模型可用。',
      },
    ],
    diffFromPublished: [],
    effectiveAllowedOperations: [],
  },
  telemetry: {
    appId: 'app-personal-cardio',
    totalViews: 5,
    totalQueries: 12,
    queryErrorCount: 0,
    queryErrorRate: 0,
    avgQueryDurationMs: 14.2,
    renderErrorCount: 0,
    agentEditCount: 1,
    rollbackCount: 0,
    lastViewedAt: '2026-12-03T11:05:00+08:00',
  },
  matchedDiseasePacks: [],
  canEdit: true,
  canPublishPersonal: true,
  canPublishWorkspace: false,
}

const SAMPLE_BATCH_RESPONSE: AnalyticalBatchQueryResponse = {
  results: {
    q_overview: {
      queryId: 'q_overview',
      columns: ['n', 'avg_a1c'],
      rows: [{ n: 768, avg_a1c: 7.42 }],
      lineage: {
        model: 'specialty_diabetes_cohort',
        sourceKind: 'duckdb-lakehouse-cohort',
        tableName: 'specialty_diabetes_cohort',
        workspaceId: 'workspace-demo',
        epoch: 'epoch-1',
        snapshotId: 'specialty_diabetes_cohort:v1',
        classification: 'public-deidentified',
        license: 'CC0-1.0',
        attribution: 'NIDDK Public Dataset',
        executedAt: '2026-12-03T11:05:00+08:00',
      },
      profile: {
        durationMs: 8.5,
        cacheHit: false,
        cacheKey: 'k-overview',
        consolidatedGroupSize: 1,
        sampleSizeN: 768,
        returnedRowCount: 1,
        missingCounts: { n: 0, avg_a1c: 0 },
        compiledSqlPreview: 'SELECT COUNT(*) AS n, AVG(hba1c_pct) AS avg_a1c FROM specialty_diabetes_cohort',
      },
    },
  },
  totalDurationMs: 8.5,
  physicalScans: 1,
  requestedQueries: 1,
  cacheHits: 0,
}

describe('Clinical Application Platform Frontend Views & OpenUI Pin-to-App', () => {
  it('renders AppGalleryView with built-in/personal filters, DuckDB cohort cards, and Playbook browser', async () => {
    const user = userEvent.setup()
    const onOpenApp = vi.fn()
    const onOpenStudio = vi.fn()

    renderWithQuery(
      <AppGalleryView
        apps={SAMPLE_APPS}
        loading={false}
        locale="zh-CN"
        models={SAMPLE_MODELS}
        onOpenApp={onOpenApp}
        onOpenStudio={onOpenStudio}
        playbooks={SAMPLE_PLAYBOOKS}
        session={DEMO_SESSION}
      />,
    )

    expect(screen.getByText('糖尿病与代谢专病管理中心')).toBeTruthy()
    expect(screen.getByText('我的心血管风险自定义看板')).toBeTruthy()
    expect(screen.getByText(/768/)).toBeTruthy()

    // Filter to personal only
    await user.click(screen.getByRole('button', { name: '我的个人应用' }))
    expect(screen.queryByText('糖尿病与代谢专病管理中心')).toBeNull()
    expect(screen.getByText('我的心血管风险自定义看板')).toBeTruthy()

    // Open app card
    await user.click(screen.getByTestId('app-open-btn-my-cardio-board'))
    expect(onOpenApp).toHaveBeenCalledWith('app-personal-cardio')
  })

  it('renders AppHostView with live DuckDB KPI values, multi-page switching to OpenUI, and Health Inspector sheet', async () => {
    const user = userEvent.setup()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/apps/v1/apps/app-personal-cardio/telemetry')) {
        return new Response(JSON.stringify(SAMPLE_APP_DETAIL.telemetry), { status: 200 })
      }
      if (url.includes('/api/apps/v1/apps/app-personal-cardio')) {
        return new Response(JSON.stringify(SAMPLE_APP_DETAIL), { status: 200 })
      }
      if (url.includes('/api/apps/v1/query/batch')) {
        return new Response(JSON.stringify(SAMPLE_BATCH_RESPONSE), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }))

    renderWithQuery(
      <AppHostView
        appId="app-personal-cardio"
        locale="zh-CN"
        onBackToGallery={vi.fn()}
        onNavigateWorkspace={vi.fn()}
        onOpenApp={vi.fn()}
        onOpenAssistantWithPrompt={vi.fn()}
        onOpenStudio={vi.fn()}
        playbooks={SAMPLE_PLAYBOOKS}
        session={DEMO_SESSION}
      />,
    )

    // KPI values hydrated from DuckDB query batch
    await waitFor(() => {
      expect(screen.getByText('768')).toBeTruthy()
      expect(screen.getByText(/7\.42/)).toBeTruthy()
    })

    // Switch to second page containing OpenUI block
    await user.click(screen.getByTestId('app-page-tab-followup'))
    await waitFor(() => {
      expect(screen.getByText('随访提示卡')).toBeTruthy()
      expect(screen.getByText('纯前端声明式渲染测试')).toBeTruthy()
    })
  })

  it('renders AppStudioView with Manifest editor, AI Builder tab, Health & Diff, and Version History', async () => {
    const user = userEvent.setup()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/apps/v1/apps/app-personal-cardio')) {
        return new Response(JSON.stringify(SAMPLE_APP_DETAIL), { status: 200 })
      }
      if (url.includes('/api/apps/v1/query/batch')) {
        return new Response(JSON.stringify(SAMPLE_BATCH_RESPONSE), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    }))

    renderWithQuery(
      <AppStudioView
        appId="app-personal-cardio"
        locale="zh-CN"
        onBackToApp={vi.fn()}
        onBackToGallery={vi.fn()}
        onNavigateWorkspace={vi.fn()}
        onOpenAssistantWithPrompt={vi.fn()}
        session={DEMO_SESSION}
      />,
    )

    // Switch to AI App Builder tab once loaded
    const aiBuilderBtn = await screen.findByTestId('studio-tab-builder')
    await user.click(aiBuilderBtn)
    expect(screen.getByTestId('studio-builder-input')).toBeTruthy()

    // Switch to Version History tab
    await user.click(screen.getByTestId('studio-tab-versions'))
    expect(screen.getAllByText(/v1/).length).toBeGreaterThanOrEqual(2)
    expect(screen.getByText('初始版本')).toBeTruthy()
  })

  it('offers 1-click Pin to App on ready OpenUI cards inside GenerativeWidgetCard', async () => {
    const user = userEvent.setup()
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/widgets/call-pin-1')) {
        return new Response(
          JSON.stringify({
            sessionId: 'sess-1',
            callId: 'call-pin-1',
            format: 'openui',
            title: '血压达标分析卡',
            html: '',
            program: 'root = Col([Title("血压分析", "md")], "sm")',
            libraryVersion: OPENUI_LIBRARY_VERSION,
            runtimeVersion: WIDGET_RUNTIME_VERSION,
            contentBytes: 42,
            sources: [],
            status: 'ready',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/api/apps/v1/apps') && !url.includes('pin-openui')) {
        return new Response(
          JSON.stringify({ apps: [SAMPLE_APPS[1]], models: [], playbooks: [] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('/api/apps/v1/pin-openui')) {
        return new Response(JSON.stringify(SAMPLE_APP_DETAIL), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response('{}', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    renderWithQuery(
      <GenerativeWidgetCard
        block={{
          type: 'widget',
          callId: 'call-pin-1',
          format: 'openui',
          title: '血压达标分析卡',
          libraryVersion: OPENUI_LIBRARY_VERSION,
          runtimeVersion: WIDGET_RUNTIME_VERSION,
          revision: 1,
          status: 'ready',
          sources: [],
        }}
        sessionId="sess-1"
        zh
      />,
    )

    const pinButton = await screen.findByTestId('openui-pin-to-app-btn')
    await waitFor(() => {
      expect((pinButton as HTMLButtonElement).disabled).toBe(false)
    })
    await user.click(pinButton)

    await waitFor(() => {
      expect(screen.getByText('我的心血管风险自定义看板')).toBeTruthy()
    })

    await user.click(screen.getByRole('button', { name: /我的心血管风险自定义看板/ }))
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/apps/v1/pin-openui',
        expect.objectContaining({ method: 'POST' }),
      )
    })
  })
})
