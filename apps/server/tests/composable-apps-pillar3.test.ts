import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  APP_MANIFEST_SCHEMA_VERSION,
  appDetailResponseSchema,
  appPlatformAnalyticsResponseSchema,
  appPlatformComputeResponseSchema,
  appPlatformResearchResponseSchema,
  appPlatformRetrievalResponseSchema,
  compileAppTsxResponseSchema,
  type AppManifest,
} from '@clinmesh/contracts/applications'
import { clinMeshAssetManifestSchema } from '@clinmesh/contracts/data-foundation'
import { OPENUI_LIBRARY_VERSION } from '@clinmesh/contracts/openui'
import type { JsonChatCompletionsProvider } from '../src/infrastructure/ai/openai-chat-completions.ts'
import { createClinMeshRuntime } from '../src/runtime.ts'
import { persona, signIn, StubSyntheaProvider } from './fixtures/consultation.ts'

const origin = 'http://localhost'
const demoPassword = 'Synthetic-Demo-Password-2026!'
const runtimes: Array<Awaited<ReturnType<typeof createClinMeshRuntime>>> = []
const directories: string[] = []

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map(r => r.close()))
  await Promise.all(directories.splice(0).map(d => rm(d, { recursive: true, force: true })))
})

const personaProvider: JsonChatCompletionsProvider = {
  async completeJson() {
    return { content: JSON.stringify(persona), model: 'synthetic-persona' }
  },
}

const jsonHeaders = (cookie: string) => ({
  cookie,
  origin,
  'content-type': 'application/json',
})

async function createRuntime() {
  const dir = await mkdtemp(join(tmpdir(), 'clinmesh-pillar3-apps-'))
  directories.push(dir)
  const runtime = await createClinMeshRuntime({
    authBaseUrl: origin,
    authSecret: 'test-auth-secret-with-at-least-32-characters',
    chatCompletionsProvider: personaProvider,
    consultationModel: 'synthetic-consultation',
    patientPersonaModel: 'synthetic-persona',
    cursorSecret: 'test-cursor-secret-with-at-least-32-characters',
    databasePath: join(dir, 'clinmesh.sqlite'),
    dataGovernance: {
      runtimeDataDir: dir,
      blobRootDir: join(dir, 'blobs'),
    },
    demoPassword,
    migrationMode: 'apply',
    mockTokensPerSecond: 100_000,
    outboxRetryDelayMs: 0,
    syntheaProvider: new StubSyntheaProvider(),
    trustedOrigins: [origin],
  })
  runtimes.push(runtime)
  return { runtime, dir }
}

function buildComposableManifest(overrides?: Partial<AppManifest>): AppManifest {
  return {
    schemaVersion: APP_MANIFEST_SCHEMA_VERSION,
    slug: 'composable-test-app',
    title: '可组合数据科研应用测试',
    description: '验证任意 Catalog 数据集查询、能力声明门禁与跨模块只读桥接。',
    specialty: 'cardiology',
    tags: ['组合应用'],
    runtimeMode: 'host-native',
    allowedRoles: [],
    declaredOperations: [],
    capabilities: {
      analytics: {
        enabled: true,
        allowedDatasetKeys: [],
        allowMosaicSql: true,
        requireObservedOnly: false,
      },
      research: {
        enabled: true,
        scopes: ['projects', 'evidence', 'bundles', 'wiki', 'radar'],
        allowedProjectIds: [],
      },
      retrieval: {
        enabled: true,
        allowedModes: ['fast', 'balanced'],
        allowExternalProviders: false,
        allowedProviders: [],
      },
      compute: {
        enabled: true,
        scopes: ['jobs', 'logs'],
      },
    },
    clinicalDisclaimer: '仅用于测试，不构成正式临床决策。',
    dependencies: {
      openUiLibraryVersion: OPENUI_LIBRARY_VERSION,
      datasetModels: ['specialty_diabetes_cohort'],
      catalogDatasets: ['nhanes-glycemic-sample@1.0.0'],
      diseasePackSpecialties: [],
      playbookIds: [],
    },
    queries: [],
    pages: [
      {
        id: 'main',
        title: '概览',
        icon: 'activity',
        blocks: [
          {
            id: 'blk-md',
            type: 'markdown',
            title: '测试说明',
            content: '验证组合能力接口。',
            tone: 'info',
          },
        ],
      },
    ],
    ...overrides,
  }
}

describe('Pillar 3: Composable /apps Platform & Arbitrary Data Catalog Queries', () => {
  it('loads the 5th built-in composable template with zero validation errors and platformAvailability', async () => {
    const { runtime } = await createRuntime()
    const cookie = await signIn(runtime, 'doctor@demo.clinmesh.local', demoPassword, origin)

    const res = await runtime.app.request('/api/apps/v1/apps/app-builtin-cardiorenal-evidence-hub', {
      headers: { cookie },
    })
    expect(res.status).toBe(200)
    const detail = appDetailResponseSchema.parse(await res.json())
    expect(detail.manifest.slug).toBe('cardiorenal-evidence-hub')
    expect(detail.validation.ok).toBe(true)
    expect(detail.validation.errorCount).toBe(0)
    expect(detail.platformAvailability).toEqual({
      analytics: true,
      research: true,
      retrieval: true,
      compute: true,
    })
  })

  it('executes semantic, Perspective, and Mosaic queries over an arbitrary Zone 2 Data Catalog CSV asset with uppercase columns', async () => {
    const { runtime, dir } = await createRuntime()
    const cookie = await signIn(runtime, 'doctor@demo.clinmesh.local', demoPassword, origin)

    // Register a Zone 2 CSV asset with NHANES-style uppercase columns
    await mkdir(join(dir, 'blobs'), { recursive: true })
    const csvPath = join(dir, 'blobs', 'nhanes_glycemic_sample.csv')
    await writeFile(
      csvPath,
      [
        'GROUP_ID,LBXGH,WTMEC2YR,CONTROLLED',
        'A,6.4,1200.5,1',
        'A,6.8,1100.0,1',
        'B,8.2,950.0,0',
        'B,7.9,1050.0,0',
      ].join('\n'),
      'utf8',
    )
    runtime.dataGovernance!.catalog.registerAsset(clinMeshAssetManifestSchema.parse({
      schemaVersion: 'clinmesh.asset.v1',
      id: 'nhanes-glycemic-sample',
      version: '1.0.0',
      category: 'research',
      packKind: 'dataset-package',
      title: 'NHANES 糖化血红蛋白抽样表',
      classification: 'public-deidentified',
      origin: 'open-dataset',
      nature: 'observed',
      deidentification: {
        attestedBy: 'clinmesh-test-suite',
        attestedAt: new Date().toISOString(),
        method: 'cdc-nhanes-public-deidentified',
        noDirectIdentifiers: true,
      },
      source: { publisher: 'CDC/NHANES', sourceId: 'nhanes-glycemic-sample' },
      license: { id: 'CC0-1.0', redistribution: true, attribution: 'CDC NHANES Public Release' },
      storage: { format: 'csv', uri: csvPath },
      createdAt: new Date().toISOString(),
    }))

    // Create a composable custom app with analytics + Mosaic enabled
    const createRes = await runtime.app.request('/api/apps/v1/apps', {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({
        title: 'NHANES 组合分析应用',
        manifest: buildComposableManifest(),
      }),
    })
    expect(createRes.status).toBe(201)
    const created = appDetailResponseSchema.parse(await createRes.json())
    const appId = created.app.appId

    // 1. Semantic query targeting arbitrary Catalog assetKey with uppercase columns
    const semRes = await runtime.app.request(`/api/apps/v1/apps/${appId}/platform/analytics`, {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({
        operation: {
          kind: 'semantic',
          includeProfile: true,
          queries: [
            {
              id: 'q_nhanes_a1c',
              title: '按分组统计 LBXGH 均值与达标率',
              datasetKey: 'nhanes-glycemic-sample@1.0.0',
              dimensions: ['GROUP_ID'],
              measures: [
                { id: 'n', label: '例数', agg: 'count' },
                { id: 'avg_a1c', label: 'LBXGH 均值', agg: 'avg', field: 'LBXGH', precision: 2 },
                { id: 'ctrl_pct', label: '达标率', agg: 'ratio', field: 'CONTROLLED', numeratorEquals: 1, precision: 1 },
              ],
              filters: [],
              orderBy: [{ field: 'GROUP_ID', direction: 'asc' }],
              limit: 10,
            },
          ],
        },
      }),
    })
    expect(semRes.status).toBe(200)
    const semBody = appPlatformAnalyticsResponseSchema.parse(await semRes.json())
    expect(semBody.kind).toBe('semantic')
    if (semBody.kind === 'semantic') {
      const qRes = semBody.batch.results.q_nhanes_a1c!
      expect(qRes.lineage.datasetKey).toBe('nhanes-glycemic-sample@1.0.0')
      expect(qRes.lineage.nature).toBe('observed')
      expect(qRes.rows).toHaveLength(2)
      expect(qRes.rows[0]?.GROUP_ID).toBe('A')
      expect(Number(qRes.rows[0]?.avg_a1c)).toBeCloseTo(6.6, 2)
      expect(Number(qRes.rows[0]?.ctrl_pct)).toBeCloseTo(100, 1)
      expect(qRes.rows[1]?.GROUP_ID).toBe('B')
      expect(Number(qRes.rows[1]?.ctrl_pct)).toBeCloseTo(0, 1)
    }

    // 2. Perspective execution on arbitrary Catalog asset
    const perspRes = await runtime.app.request(`/api/apps/v1/apps/${appId}/platform/analytics`, {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({
        operation: {
          kind: 'perspective',
          datasetKey: 'nhanes-glycemic-sample@1.0.0',
          viewConfig: {
            groupBy: ['GROUP_ID'],
            splitBy: [],
            columns: ['LBXGH'],
            aggregates: { LBXGH: 'avg' },
            filters: [],
            sort: [{ column: 'GROUP_ID', direction: 'asc' }],
            limit: 10,
            offset: 0,
          },
        },
      }),
    })
    expect(perspRes.status).toBe(200)
    const perspBody = appPlatformAnalyticsResponseSchema.parse(await perspRes.json())
    expect(perspBody.kind).toBe('perspective')
    if (perspBody.kind === 'perspective') {
      expect(perspBody.result.nature).toBe('observed')
      expect(perspBody.result.rowCount).toBe(2)
    }

    // 3. Mosaic sandbox SQL execution on arbitrary Catalog asset
    const mosaicRes = await runtime.app.request(`/api/apps/v1/apps/${appId}/platform/analytics`, {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({
        operation: {
          kind: 'mosaic',
          datasetKey: 'nhanes-glycemic-sample@1.0.0',
          sql: 'SELECT "GROUP_ID", AVG("LBXGH") AS avg_gh FROM dataset GROUP BY "GROUP_ID" ORDER BY "GROUP_ID" ASC',
          maxRows: 10,
        },
      }),
    })
    expect(mosaicRes.status).toBe(200)
    const mosaicBody = appPlatformAnalyticsResponseSchema.parse(await mosaicRes.json())
    expect(mosaicBody.kind).toBe('mosaic')
    if (mosaicBody.kind === 'mosaic') {
      expect(mosaicBody.result.rows).toHaveLength(2)
      expect(mosaicBody.result.rows[0]?.GROUP_ID).toBe('A')
    }
  })

  it('enforces fail-closed 403 capabilities, requireObservedOnly, retrieval PHI sanitization, compute path redaction, and 503 degradation', async () => {
    const { runtime } = await createRuntime()
    const cookie = await signIn(runtime, 'doctor@demo.clinmesh.local', demoPassword, origin)

    // Create a locked-down app with default capabilities (Mosaic/Research/Retrieval/Compute OFF) + requireObservedOnly
    const lockedRes = await runtime.app.request('/api/apps/v1/apps', {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({
        title: '严格隔离应用',
        manifest: buildComposableManifest({
          slug: 'locked-down-app',
          capabilities: {
            analytics: {
              enabled: true,
              allowedDatasetKeys: [],
              allowMosaicSql: false,
              requireObservedOnly: true,
            },
            research: {
              enabled: false,
              scopes: [],
              allowedProjectIds: [],
            },
            retrieval: {
              enabled: false,
              allowedModes: ['fast'],
              allowExternalProviders: false,
              allowedProviders: [],
            },
            compute: {
              enabled: false,
              scopes: [],
            },
          },
        }),
      }),
    })
    expect(lockedRes.status).toBe(201)
    const lockedAppId = appDetailResponseSchema.parse(await lockedRes.json()).app.appId

    // Mosaic blocked with 403
    const mosaicDenied = await runtime.app.request(`/api/apps/v1/apps/${lockedAppId}/platform/analytics`, {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({
        operation: {
          kind: 'mosaic',
          datasetKey: 'specialty_diabetes_cohort',
          sql: 'SELECT COUNT(*) AS n FROM dataset',
        },
      }),
    })
    expect(mosaicDenied.status).toBe(403)

    // Simulated dataset blocked by requireObservedOnly (403)
    const simDenied = await runtime.app.request(`/api/apps/v1/apps/${lockedAppId}/platform/analytics`, {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({
        operation: {
          kind: 'perspective',
          datasetKey: 'his_encounters',
          viewConfig: { groupBy: [], splitBy: [], columns: [], aggregates: {}, filters: [], sort: [], limit: 5, offset: 0 },
        },
      }),
    })
    expect(simDenied.status).toBe(403)

    // Research, Retrieval, Compute all fail-closed with 403
    const resDenied = await runtime.app.request(`/api/apps/v1/apps/${lockedAppId}/platform/research`, {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({ operation: { kind: 'projects.list' } }),
    })
    expect(resDenied.status).toBe(403)

    const retDenied = await runtime.app.request(`/api/apps/v1/apps/${lockedAppId}/platform/retrieval`, {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({ operation: { kind: 'search', query: '糖尿病', mode: 'fast', scenario: 'clinical', limit: 5 } }),
    })
    expect(retDenied.status).toBe(403)

    const compDenied = await runtime.app.request(`/api/apps/v1/apps/${lockedAppId}/platform/compute`, {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({ operation: { kind: 'jobs.list', limit: 5 } }),
    })
    expect(compDenied.status).toBe(403)

    // Now create an enabled composable app to test PHI stripping, exploratory firewall, compute redaction, and 503 degradation
    const openRes = await runtime.app.request('/api/apps/v1/apps', {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({
        title: '全能力组合应用',
        manifest: buildComposableManifest({ slug: 'full-composable-app' }),
      }),
    })
    const openAppId = appDetailResponseSchema.parse(await openRes.json()).app.appId

    // Retrieval strips Chinese ID, phone, and MRN before searching
    const retOk = await runtime.app.request(`/api/apps/v1/apps/${openAppId}/platform/retrieval`, {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({
        operation: {
          kind: 'search',
          query: '患者 110101199001011234 手机 13812345678 PAT-998877 糖尿病 指南',
          mode: 'fast',
          scenario: 'clinical',
          limit: 5,
        },
      }),
    })
    expect(retOk.status).toBe(200)
    const retBody = appPlatformRetrievalResponseSchema.parse(await retOk.json())
    expect(retBody.kind).toBe('search')
    if (retBody.kind === 'search') {
      expect(retBody.sanitizedQuery).not.toContain('110101199001011234')
      expect(retBody.sanitizedQuery).not.toContain('13812345678')
      expect(retBody.sanitizedQuery).not.toContain('PAT-998877')
      expect(retBody.sanitizedQuery).toContain('糖尿病')
    }

    // Research always returns exploratory-research-only clinical firewall marker
    const researchOk = await runtime.app.request(`/api/apps/v1/apps/${openAppId}/platform/research`, {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({ operation: { kind: 'projects.list' } }),
    })
    expect(researchOk.status).toBe(200)
    const researchBody = appPlatformResearchResponseSchema.parse(await researchOk.json())
    expect(researchBody.clinicalFirewallNotice).toBe('exploratory-research-only')

    // Compute jobs.list works read-only and redacts host path keys
    const computeOk = await runtime.app.request(`/api/apps/v1/apps/${openAppId}/platform/compute`, {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({ operation: { kind: 'jobs.list', limit: 10 } }),
    })
    expect(computeOk.status).toBe(200)
    const computeBody = appPlatformComputeResponseSchema.parse(await computeOk.json())
    expect(computeBody.kind).toBe('jobs.list')
    expect(JSON.stringify(computeBody.data)).not.toContain('workDir')
    expect(JSON.stringify(computeBody.data)).not.toContain('stdoutPath')

    // Graceful 503 when a module bridge is detached
    runtime.applications!.attachComputeBridge?.(undefined)
    const compute503 = await runtime.app.request(`/api/apps/v1/apps/${openAppId}/platform/compute`, {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({ operation: { kind: 'jobs.list', limit: 5 } }),
    })
    expect(compute503.status).toBe(503)
  })

  it('compiles a composable React 19 TSX sandbox app using upgraded @clinmesh/app-sdk hooks and components', async () => {
    const { runtime } = await createRuntime()
    const cookie = await signIn(runtime, 'doctor@demo.clinmesh.local', demoPassword, origin)

    const tsxSource = `
import React, { useState } from 'react'
import {
  useAppContext,
  useDatasetQuery,
  useResearchData,
  useRetrievalSearch,
  useComputeJobs,
  useAppAction,
  AppTabs,
  AppMetricGrid,
  AppEvidenceList,
  AppLineChart,
  AppEmptyState,
  AppDataNatureBadge,
  AppButton,
} from '@clinmesh/app-sdk'

export default function ComposableCardiorenalApp() {
  const ctx = useAppContext()
  const [tab, setTab] = useState('cohort')
  const dataset = useDatasetQuery({ kind: 'list-datasets' })
  const research = useResearchData({ kind: 'projects.list' })
  const retrieval = useRetrievalSearch({ kind: 'search', query: '糖尿病', mode: 'fast', scenario: 'clinical', limit: 5 })
  const jobs = useComputeJobs({ kind: 'jobs.list', limit: 5 })
  const actions = useAppAction()

  return (
    <div>
      <AppDataNatureBadge nature="observed" />
      <AppMetricGrid items={[{ label: '数据集数', value: dataset.data ? 1 : 0 }, { label: '科研项目', value: research.loading ? 0 : 1 }]} />
      <AppTabs
        value={tab}
        onChange={setTab}
        tabs={[
          {
            value: 'cohort',
            label: '队列趋势',
            content: <AppLineChart data={[{ label: 'G1', value: 92 }, { label: 'G3a', value: 52 }]} unit="mL/min" />,
          },
          {
            value: 'evidence',
            label: '科研与检索',
            content: (
              <div>
                <AppEvidenceList items={[]} emptyText={retrieval.loading ? '检索中' : '暂无证据'} />
                <AppEmptyState title={jobs.loading ? '加载中' : '无计算作业'} />
                <AppButton onClick={() => actions.openSpace({ space: 'research' })}>前往科研工作室</AppButton>
                <AppButton onClick={() => actions.openAssistant('分析当前心肾队列', { space: 'apps', appId: ctx.appId })}>转交助手</AppButton>
              </div>
            ),
          },
        ]}
      />
    </div>
  )
}
`

    const compileRes = await runtime.app.request('/api/apps/v1/compile-tsx', {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({
        entryFile: 'src/App.tsx',
        sourceFiles: { 'src/App.tsx': tsxSource },
      }),
    })
    expect(compileRes.status).toBe(200)
    const compiled = compileAppTsxResponseSchema.parse(await compileRes.json())
    expect(compiled.ok).toBe(true)
    expect(compiled.diagnostics).toHaveLength(0)
    expect(compiled.bundleBytes).toBeGreaterThan(0)
    expect(compiled.bundleBytes).toBeLessThan(512 * 1024)
  })

  it('closes query/batch capability bypass, enforces allowExternalProviders=false on retrieval, and validates radar scopes', async () => {
    const { runtime } = await createRuntime()
    const cookie = await signIn(runtime, 'doctor@demo.clinmesh.local', demoPassword, origin)

    // 1. Create an app restricted to specialty_diabetes_cohort with requireObservedOnly=true and allowExternalProviders=false
    const restrictedRes = await runtime.app.request('/api/apps/v1/apps', {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({
        title: '权限收紧回归应用',
        manifest: buildComposableManifest({
          slug: 'strict-capability-regression',
          capabilities: {
            analytics: {
              enabled: true,
              allowedDatasetKeys: ['specialty_diabetes_cohort'],
              allowMosaicSql: false,
              requireObservedOnly: true,
            },
            research: {
              enabled: true,
              scopes: ['evidence'],
              allowedProjectIds: ['proj-allowed-only'],
            },
            retrieval: {
              enabled: true,
              allowedModes: ['fast'],
              allowExternalProviders: false,
              allowedProviders: ['local-guidelines', 'local-library'],
            },
            compute: {
              enabled: false,
              scopes: [],
            },
          },
          pages: [
            {
              id: 'p-radar',
              title: '雷达权限校验页',
              icon: 'book',
              blocks: [
                {
                  id: 'b-radar-without-scope',
                  type: 'retrieval-feed',
                  title: '前沿雷达流（缺少 radar scope）',
                  source: 'radar-feed',
                  allowUserQuery: false,
                  mode: 'fast',
                  scenario: 'research',
                  radarStatus: 'all',
                  limit: 5,
                },
              ],
            },
          ],
        }),
      }),
    })
    expect(restrictedRes.status).toBe(201)
    const restrictedDetail = appDetailResponseSchema.parse(await restrictedRes.json())
    const restrictedAppId = restrictedDetail.app.appId

    // Validator must flag missing capabilities.research.scopes "radar" for source="radar-feed"
    expect(restrictedDetail.validation.issues.some(i => i.code === 'radar-capability-required')).toBe(true)

    // 2. POST /api/apps/v1/query/batch with appId must block dataset outside allowedDatasetKeys (403)
    const batchDisallowedDs = await runtime.app.request('/api/apps/v1/query/batch', {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({
        appId: restrictedAppId,
        queries: [{
          id: 'q_disallowed',
          title: 'Disallowed cohort',
          model: 'specialty_ckd_cohort',
          dimensions: [],
          measures: [{ id: 'n', label: 'N', agg: 'count' }],
          filters: [],
          orderBy: [],
          limit: 5,
        }],
      }),
    })
    expect(batchDisallowedDs.status).toBe(403)

    // 3. POST /api/apps/v1/query/batch with appId must enforce requireObservedOnly (simulated cohort -> 403)
    const batchSimulated = await runtime.app.request('/api/apps/v1/query/batch', {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({
        appId: restrictedAppId,
        queries: [{
          id: 'q_sim',
          title: 'Simulated cohort',
          model: 'specialty_diabetes_cohort',
          dimensions: [],
          measures: [{ id: 'n', label: 'N', agg: 'count' }],
          filters: [],
          orderBy: [],
          limit: 5,
        }],
      }),
    })
    expect(batchSimulated.status).toBe(403)

    // 4. Platform retrieval with allowExternalProviders=false must reject explicit external provider (403)
    const externalProviderDenied = await runtime.app.request(`/api/apps/v1/apps/${restrictedAppId}/platform/retrieval`, {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({
        operation: {
          kind: 'search',
          query: 'diabetes SGLT2',
          mode: 'fast',
          scenario: 'clinical',
          providers: ['pubmed'],
          limit: 5,
        },
      }),
    })
    expect(externalProviderDenied.status).toBe(403)

    // 5. Platform retrieval with local provider succeeds cleanly
    const localProviderOk = await runtime.app.request(`/api/apps/v1/apps/${restrictedAppId}/platform/retrieval`, {
      method: 'POST',
      headers: jsonHeaders(cookie),
      body: JSON.stringify({
        operation: {
          kind: 'search',
          query: '糖尿病',
          mode: 'fast',
          scenario: 'clinical',
          providers: ['local-guidelines'],
          limit: 5,
        },
      }),
    })
    expect(localProviderOk.status).toBe(200)
  })
})
