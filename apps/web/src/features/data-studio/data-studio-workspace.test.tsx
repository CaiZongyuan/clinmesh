// @vitest-environment jsdom
import type { SessionContext } from '@clinmesh/contracts/his'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { tableFromIPC } from 'apache-arrow'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { DataStudioWorkspace } from './DataStudioWorkspace.tsx'
import { ClinMeshMosaicSandboxConnector } from './explorers/mosaic/MosaicExplorer.tsx'
import { useSpaceNavigationStore } from '../../shell/space-navigation-store.ts'

const recordBodySchema = z.object({
  version: z.string().optional(),
  rowCount: z.number().optional(),
}).passthrough()

const semanticBatchBodySchema = z.object({
  queries: z.array(z.object({
    dimensions: z.array(z.string()),
    measures: z.array(z.object({
      agg: z.string(),
      field: z.string().optional(),
    })),
  })),
})

const virtualSliceBodySchema = z.object({
  viewConfig: z.object({
    groupBy: z.array(z.string()),
    aggregates: z.record(z.string(), z.string()),
  }),
})

const ADMIN_SESSION: SessionContext = {
  actor: {
    actorId: 'actor-admin-1',
    epoch: 'epoch-1',
    locationId: 'loc-admin',
    organizationId: 'org-clinmesh',
    practitionerId: 'prac-admin',
    practitionerRoleId: 'pr-admin',
    roleCode: 'administrator',
    scenarioRunId: 'run-1',
    workspaceId: 'workspace-demo',
  },
  availableRoles: [
    {
      code: 'administrator',
      id: 'pr-admin',
      locationId: 'loc-admin',
      organizationId: 'org-clinmesh',
      practitionerId: 'prac-admin',
      practitionerName: '系统管理员',
    },
  ],
  user: {
    email: 'admin@demo.clinmesh.local',
    id: 'user-admin',
    name: '系统管理员',
  },
}

const SAMPLE_SHA256 = 'a'.repeat(64)
const SAMPLE_SHA256_B = 'b'.repeat(64)

const MOCK_CATALOG_ASSETS = {
  items: [
    {
      assetId: 'open-uci-heart',
      version: '1.0.0',
      registeredAt: '2026-12-06T08:00:00Z',
      manifest: {
        schemaVersion: 'clinmesh.asset.v1',
        id: 'open-uci-heart',
        version: '1.0.0',
        category: 'research',
        packKind: 'dataset-package',
        title: 'UCI Cleveland Heart Disease Cohort',
        classification: 'public-deidentified',
        origin: 'open-dataset',
        nature: 'observed',
        source: {
          publisher: 'UCI ML Repository',
          sourceId: 'uci-heart-cleveland',
        },
        license: {
          id: 'CC-BY-4.0',
          redistribution: true,
        },
        deidentification: {
          attestedBy: 'clinmesh-curator',
          attestedAt: '2026-12-06T08:00:00Z',
          method: 'public-open-deidentified',
          noDirectIdentifiers: true,
        },
        storage: {
          format: 'parquet',
          uri: 'lake/open_uci_heart.parquet',
          sha256: SAMPLE_SHA256,
          byteLength: 42_000,
        },
        createdAt: '2026-12-06T08:00:00Z',
      },
    },
    {
      assetId: 'open-uci-heart',
      version: '2.0.0',
      registeredAt: '2026-12-06T09:00:00Z',
      manifest: {
        schemaVersion: 'clinmesh.asset.v1',
        id: 'open-uci-heart',
        version: '2.0.0',
        category: 'research',
        packKind: 'dataset-package',
        title: 'UCI Cleveland Heart Disease Cohort v2',
        classification: 'public-deidentified',
        origin: 'open-dataset',
        nature: 'observed',
        source: {
          publisher: 'UCI ML Repository',
          sourceId: 'uci-heart-cleveland',
        },
        license: {
          id: 'CC-BY-4.0',
          redistribution: true,
        },
        deidentification: {
          attestedBy: 'clinmesh-curator',
          attestedAt: '2026-12-06T09:00:00Z',
          method: 'public-open-deidentified',
          noDirectIdentifiers: true,
        },
        storage: {
          format: 'parquet',
          uri: 'lake/open_uci_heart_v2.parquet',
          sha256: SAMPLE_SHA256_B,
          byteLength: 48_000,
        },
        createdAt: '2026-12-06T09:00:00Z',
      },
    },
  ],
  total: 2,
}

const MOCK_POLICY = {
  workspaceId: 'workspace-demo',
  enforcementMode: 'advisory',
  updatedAt: '2026-12-06T08:00:00Z',
  auditEvents: [],
}

const MOCK_SOURCES = {
  items: [
    {
      sourceId: 'mimic-demo-local',
      title: 'MIMIC-IV Demo 2.2 Local',
      kind: 'local',
      rootDir: '/data/mimic-iv-demo',
      hasCredentials: false,
      createdAt: '2026-12-06T08:00:00Z',
      updatedAt: '2026-12-06T08:00:00Z',
    },
  ],
  total: 1,
}

const MOCK_DATASETS = {
  datasets: [
    {
      datasetKey: 'specialty_cardiovascular_cohort',
      sourceKind: 'semantic-model',
      title: 'UCI Cleveland Heart Cohort',
      description: 'Real observed heart disease cohort',
      modelId: 'specialty_cardiovascular_cohort',
      nature: 'observed',
      classification: 'public-deidentified',
      rowCountEstimate: 303,
      format: 'parquet',
      columns: [
        { name: 'sex', type: 'string', label: 'Sex' },
        { name: 'age', type: 'number', label: 'Age' },
        { name: 'cholesterol', type: 'number', label: 'Cholesterol' },
      ],
    },
    {
      datasetKey: 'open-uci-heart@1.0.0',
      sourceKind: 'catalog-asset',
      title: 'UCI Heart Catalog Parquet',
      description: 'Catalog parquet asset v1',
      assetId: 'open-uci-heart',
      version: '1.0.0',
      nature: 'observed',
      classification: 'public-deidentified',
      rowCountEstimate: 303,
      format: 'parquet',
      columns: [
        { name: 'sex', type: 'string' },
        { name: 'age', type: 'number' },
      ],
    },
    {
      datasetKey: 'open-uci-heart@2.0.0',
      sourceKind: 'catalog-asset',
      title: 'UCI Heart Catalog Parquet v2',
      description: 'Catalog parquet asset v2',
      assetId: 'open-uci-heart',
      version: '2.0.0',
      nature: 'observed',
      classification: 'public-deidentified',
      rowCountEstimate: 412,
      format: 'parquet',
      columns: [
        { name: 'sex', type: 'string' },
        { name: 'age', type: 'number' },
      ],
    },
  ],
  models: [],
}

const MOCK_SEMANTIC_BATCH_RESPONSE = {
  results: {
    explorer_baseline: {
      id: 'explorer_baseline',
      title: 'UCI Cleveland Heart Cohort',
      model: 'specialty_cardiovascular_cohort',
      columns: [
        { name: 'sex', label: 'Sex', type: 'string' },
        { name: 'sum_cholesterol', label: 'sum(cholesterol)', type: 'number' },
      ],
      rows: [
        { sex: 'male', sum_cholesterol: 49_680 },
        { sex: 'female', sum_cholesterol: 20_640 },
      ],
      totalRows: 2,
      truncated: false,
      profile: {
        durationMs: 2.8,
        cacheHit: false,
        engine: 'duckdb-lakehouse',
        rowCount: 2,
      },
    },
  },
}

const MOCK_VIRTUAL_SLICE = {
  datasetKey: 'specialty_cardiovascular_cohort',
  nature: 'observed',
  classification: 'public-deidentified',
  schema: [
    { name: 'sex', type: 'string' },
    { name: 'age', type: 'number' },
    { name: 'cholesterol', type: 'number' },
  ],
  columns: {
    sex: ['male', 'female', 'male'],
    age: [58, 62, 49],
    cholesterol: [240, 215, 198],
  },
  rowCount: 3,
  totalRowsEstimate: 303,
  truncated: false,
  transport: 'columnar-json',
  durationMs: 4.2,
  cacheHit: false,
}

const MOCK_MOSAIC_RESPONSE = {
  datasetKey: 'specialty_cardiovascular_cohort',
  nature: 'observed',
  classification: 'public-deidentified',
  schema: [
    { name: 'sex', type: 'string' },
    { name: 'row_count', type: 'number' },
    { name: 'avg_metric', type: 'number' },
  ],
  rows: [
    { sex: 'male', row_count: 207, avg_metric: 55.2 },
    { sex: 'female', row_count: 96, avg_metric: 57.8 },
  ],
  rowCount: 2,
  truncated: false,
  transport: 'json',
  durationMs: 3.1,
  sandboxEnforced: true,
}

const MOCK_PROFILE_REPORT = {
  schemaVersion: 'clinmesh.dataset-profile.v1',
  assetId: 'open-uci-heart',
  version: '1.0.0',
  sha256: SAMPLE_SHA256,
  format: 'parquet',
  rowCount: 303,
  columnCount: 2,
  profiledAt: '2026-12-06T08:05:00Z',
  durationMs: 18,
  cached: false,
  columns: [
    {
      name: 'cholesterol',
      duckdbType: 'DOUBLE',
      rowCount: 303,
      nullCount: 6,
      missingRate: 0.02,
      distinctCount: 152,
      uniqueRate: 0.502,
      min: 126,
      max: 564,
      mean: 246.7,
      stddev: 51.8,
      p25: 211,
      p50: 241,
      p75: 275,
      iqrOutlierCount: 5,
      histogramBins: Array.from({ length: 8 }, (_, idx) => ({
        binIndex: idx,
        lowerBound: 120 + idx * 55,
        upperBound: 175 + idx * 55,
        count: 10 + idx * 5,
      })),
    },
    {
      name: 'patient_mrn',
      duckdbType: 'VARCHAR',
      rowCount: 303,
      nullCount: 0,
      missingRate: 0,
      distinctCount: 303,
      uniqueRate: 1,
      topValuesRedactedReason: 'identifier-column',
    },
  ],
}

const MOCK_PROFILE_REPORT_V2 = {
  schemaVersion: 'clinmesh.dataset-profile.v1',
  assetId: 'open-uci-heart',
  version: '2.0.0',
  sha256: SAMPLE_SHA256_B,
  format: 'parquet',
  rowCount: 412,
  columnCount: 1,
  profiledAt: '2026-12-06T09:05:00Z',
  durationMs: 11,
  cached: false,
  columns: [
    {
      name: 'systolic_bp_v2',
      duckdbType: 'DOUBLE',
      rowCount: 412,
      nullCount: 0,
      missingRate: 0,
      distinctCount: 95,
      uniqueRate: 0.231,
      min: 92,
      max: 210,
      mean: 134.5,
      stddev: 18.2,
      p25: 120,
      p50: 132,
      p75: 146,
      iqrOutlierCount: 2,
      histogramBins: [],
    },
  ],
}

const MOCK_RECORDS = {
  items: [
    {
      exportId: 'exp-rec-1',
      workspaceId: 'workspace-demo',
      assetId: 'patient-record-p1',
      assetVersion: '1.0.0',
      sourceEpoch: 'epoch-1',
      patientId: 'patient-1',
      encounterId: 'enc-1',
      nature: 'simulated',
      classification: 'synthetic',
      blobKey: 'blobs/patient-record-p1.tar',
      contentHash: SAMPLE_SHA256,
      counts: {
        timelineEvents: 12,
        fhirResources: 8,
        consultations: 4,
        mediaRefs: 1,
        fieldDerivations: 6,
        byResourceType: { Observation: 5, Condition: 3 },
        byStage: { encounter: 8, treatment: 4 },
      },
      createdBy: 'actor-admin-1',
      createdAt: '2026-12-06T08:10:00Z',
    },
  ],
  total: 1,
}

const MOCK_RECORD_DETAIL = {
  exportId: 'exp-rec-1',
  assetId: 'patient-record-p1',
  assetVersion: '1.0.0',
  blobKey: 'blobs/patient-record-p1.tar',
  manifest: {
    schemaVersion: 'clinmesh.patient-record.v1',
    recordId: 'patient-record-p1',
    version: '1.0.0',
    workspaceId: 'workspace-demo',
    sourceEpoch: 'epoch-1',
    patientId: 'patient-1',
    encounterId: 'enc-1',
    nature: 'simulated',
    classification: 'synthetic',
    usagePolicy: {
      read: 'allow',
      analysis: 'allow',
      llmEgress: 'allow',
      remoteCompute: 'allow',
      modelTraining: 'allow',
      export: 'allow',
      redistribution: 'allow',
    },
    coverage: {
      stages: ['encounter', 'treatment'],
      resourceTypes: ['Observation', 'Condition'],
      hasConsultations: true,
      hasMediaRefs: true,
    },
    counts: MOCK_RECORDS.items[0]!.counts,
    files: [
      { path: 'timeline.parquet', sha256: SAMPLE_SHA256, byteLength: 4096, mediaType: 'application/vnd.apache.parquet', format: 'parquet' },
      { path: 'fhir/Observation.ndjson', sha256: SAMPLE_SHA256_B, byteLength: 1024, mediaType: 'application/x-ndjson', format: 'ndjson' },
    ],
    mediaRefs: [],
    redactionReport: {
      strippedCaseTruth: true,
      strippedPrivateMediaBindings: true,
      strippedCredentials: true,
      strippedKeyCount: 3,
      redactedSecretCount: 0,
    },
    contentHash: SAMPLE_SHA256,
    createdAt: '2026-12-06T08:10:00Z',
  },
  patient: {
    patientId: 'patient-1',
    displayName: '测试患者',
    gender: 'male',
    identifiers: [],
    nature: 'simulated',
    classification: 'synthetic',
  },
  timeline: [],
  conversations: [],
  mediaRefs: [],
  fieldDerivations: [],
}

const MOCK_TRAJECTORIES = {
  items: [
    {
      exportId: 'exp-traj-1',
      workspaceId: 'workspace-demo',
      assetId: 'trajectory-run-1',
      assetVersion: '1.0.0',
      sourceEpoch: 'epoch-1',
      runId: 'run-1',
      patientId: 'patient-1',
      blobKey: 'blobs/trajectory-run-1.tar',
      contentHash: SAMPLE_SHA256_B,
      counts: {
        totalEvents: 14,
        byKind: { proposal: 3, 'draft-edit': 2, approval: 2, command: 4 },
        draftEditDiffs: 2,
        causalLinks: 6,
        averageEditDiffRatio: 0.25,
      },
      redactionReport: {
        strippedCoT: true,
        strippedCaseTruth: true,
        strippedCredentials: true,
        strippedCoTFieldCount: 4,
        strippedCaseTruthCount: 2,
        redactedSecretCount: 1,
      },
      createdBy: 'actor-admin-1',
      createdAt: '2026-12-06T08:12:00Z',
    },
  ],
  total: 1,
}

const MOCK_TRAJECTORY_DETAIL = {
  exportId: 'exp-traj-1',
  assetId: 'trajectory-run-1',
  assetVersion: '1.0.0',
  blobKey: 'blobs/trajectory-run-1.tar',
  manifest: {
    schemaVersion: 'clinmesh.trajectory.v1',
    trajectoryId: 'trajectory-run-1',
    version: '1.0.0',
    workspaceId: 'workspace-demo',
    sourceEpoch: 'epoch-1',
    runId: 'run-1',
    patientId: 'patient-1',
    nature: 'simulated',
    classification: 'synthetic',
    usagePolicy: MOCK_RECORD_DETAIL.manifest.usagePolicy,
    counts: MOCK_TRAJECTORIES.items[0]!.counts,
    files: [
      { path: 'events.parquet', sha256: SAMPLE_SHA256_B, byteLength: 2048, mediaType: 'application/vnd.apache.parquet', format: 'parquet' },
      { path: 'events.jsonl', sha256: SAMPLE_SHA256, byteLength: 1536, mediaType: 'application/jsonl', format: 'jsonl' },
    ],
    redactionReport: MOCK_TRAJECTORIES.items[0]!.redactionReport,
    contentHash: SAMPLE_SHA256_B,
    createdAt: '2026-12-06T08:12:00Z',
  },
  events: [],
}

const MOCK_COMPUTE_PROVIDERS = {
  trustProfile: 'local-trusted',
  config: {
    workspaceId: 'workspace-demo',
    trustProfile: 'local-trusted',
    updatedAt: '2026-12-06T08:00:00Z',
  },
  providers: [
    {
      kind: 'trusted-sql',
      available: true,
      isolationLevel: 'in-process-sandbox',
      supportsCancel: true,
      supportsStreamingLogs: true,
      allowedUnderProfiles: ['local-trusted', 'container-isolated'],
    },
    {
      kind: 'local-uv',
      available: true,
      version: 'uv 0.7.0',
      isolationLevel: 'local-process',
      supportsCancel: true,
      supportsStreamingLogs: true,
      allowedUnderProfiles: ['local-trusted'],
    },
  ],
}

const MOCK_COMPUTE_JOBS = {
  items: [
    {
      id: 'job-001',
      workspaceId: 'workspace-demo',
      idempotencyKey: 'idem-job-001',
      kind: 'transformation',
      providerKind: 'trusted-sql',
      title: 'MIMIC-IV Silver Parquet Materialization',
      spec: {
        schemaVersion: 'clinmesh.job.v1',
        idempotencyKey: 'idem-job-001',
        kind: 'transformation',
        providerKind: 'trusted-sql',
        title: 'MIMIC-IV Silver Parquet Materialization',
        inputs: [],
        program: { entrypoint: 'transform.sql' },
        parameters: {},
        envAllowlist: [],
        timeoutMs: 60_000,
        expectedOutputs: [],
        allowPublishOnVerify: false,
      },
      status: 'completed',
      publishStatus: 'verified',
      publishedAssetRefs: [],
      createdBy: 'actor-admin-1',
      createdAt: '2026-12-06T08:15:00Z',
      updatedAt: '2026-12-06T08:16:00Z',
      completedAt: '2026-12-06T08:16:00Z',
    },
  ],
  total: 1,
}

const MOCK_COMPUTE_LOGS = {
  jobId: 'job-001',
  stream: 'combined',
  cursor: 0,
  nextCursor: 2,
  hasMore: false,
  lines: [
    { offset: 0, stream: 'stdout', text: 'Materializing open_uci_heart parquet snapshot...' },
    { offset: 1, stream: 'stdout', text: 'Completed verification with 0 errors.' },
  ],
}

function renderDataStudio() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      <DataStudioWorkspace
        locale="zh-CN"
        onNavigate={vi.fn()}
        session={ADMIN_SESSION}
        virtualPatientsSlot={<div data-testid="mock-virtual-patient-studio">Mock VirtualPatientStudio Slot</div>}
      />
    </QueryClientProvider>,
  )
}

describe('DataStudioWorkspace', () => {
  interface RecordedFetch {
    readonly method: string
    readonly path: string
    readonly search: string
    readonly body: unknown
  }

  let recordedFetches: RecordedFetch[] = []
  let failRoutes: Map<string, { readonly status: number; readonly message: string }> = new Map()
  let virtualSliceOverrides: ((body: unknown) => Record<string, unknown> | null) | null = null

  beforeEach(() => {
    recordedFetches = []
    failRoutes = new Map()
    virtualSliceOverrides = null
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const path = url.pathname
      const method = (init?.method ?? 'GET').toUpperCase()
      const parsedBody: unknown = typeof init?.body === 'string' && init.body.length > 0
        ? JSON.parse(init.body)
        : undefined
      recordedFetches.push({ method, path, search: url.search, body: parsedBody })

      const routeFailure = failRoutes.get(`${method} ${path}`)
      if (routeFailure !== undefined) {
        return Response.json(
          { error: { code: 'MOCK_ERROR', message: routeFailure.message } },
          { status: routeFailure.status },
        )
      }

      if (path === '/api/data/v1/catalog/assets' && method === 'GET') {
        return Response.json(MOCK_CATALOG_ASSETS)
      }
      if (path === '/api/data/v1/catalog/sync' && method === 'POST') {
        return Response.json({ registeredCount: 2, assets: MOCK_CATALOG_ASSETS.items, missingRuntimeFiles: [] })
      }
      if (path === '/api/data/v1/policy' && method === 'GET') {
        return Response.json(MOCK_POLICY)
      }
      if (path === '/api/data/v1/policy' && method === 'PUT') {
        return Response.json({ workspaceId: 'workspace-demo', enforcementMode: 'strict', updatedAt: '2026-12-06T09:00:00Z' })
      }
      if (path === '/api/data/v1/sources' && method === 'GET') {
        return Response.json(MOCK_SOURCES)
      }
      if (path.startsWith('/api/data/v1/sources/') && method === 'DELETE') {
        return Response.json({ sourceId: 'mimic-demo-local', deleted: true })
      }
      if (path.startsWith('/api/data/v1/profile/') && (method === 'GET' || method === 'POST')) {
        const versionFromQuery = url.searchParams.get('version')
        const parsedRecord = recordBodySchema.safeParse(parsedBody)
        const versionFromBody = parsedRecord.success ? (parsedRecord.data.version ?? '') : ''
        if (versionFromQuery === '2.0.0' || versionFromBody === '2.0.0') {
          return Response.json(MOCK_PROFILE_REPORT_V2)
        }
        return Response.json(MOCK_PROFILE_REPORT)
      }
      if (path === '/api/clinical-data/v1/records' && method === 'GET') {
        return Response.json(MOCK_RECORDS)
      }
      if (path === '/api/clinical-data/v1/records/exp-rec-1' && method === 'GET') {
        return Response.json(MOCK_RECORD_DETAIL)
      }
      if (path === '/api/clinical-data/v1/trajectories' && method === 'GET') {
        return Response.json(MOCK_TRAJECTORIES)
      }
      if (path === '/api/clinical-data/v1/trajectories/exp-traj-1' && method === 'GET') {
        return Response.json(MOCK_TRAJECTORY_DETAIL)
      }
      if (path === '/api/analytics/v1/datasets' && method === 'GET') {
        return Response.json(MOCK_DATASETS)
      }
      if (path.startsWith('/api/analytics/v1/datasets/') && path.endsWith('/profile') && method === 'GET') {
        return Response.json(MOCK_PROFILE_REPORT)
      }
      if (path.startsWith('/api/analytics/v1/datasets/') && path.endsWith('/inspect') && method === 'GET') {
        return Response.json({
          kind: 'semantic-model',
          datasetKey: 'specialty_cardiovascular_cohort',
          title: 'UCI Cleveland Heart Cohort',
          description: 'Real observed heart disease cohort',
          nature: 'observed',
          classification: 'public-deidentified',
          license: 'CC-BY-4.0',
          attribution: 'UCI ML Repository',
          storageFormat: 'parquet',
          usagePolicy: {
            read: 'allow',
            analysis: 'allow',
            llmEgress: 'confirm',
            remoteCompute: 'deny',
            modelTraining: 'confirm',
            export: 'allow',
            redistribution: 'allow',
          },
          columns: MOCK_DATASETS.datasets[0]!.columns,
          upstreamLineage: ['uci-heart-cleveland'],
          downstreamLineage: ['research-study-protocol', 'analytics-explorer-table1'],
        })
      }
      if (path === '/api/analytics/v1/semantic/batch' && method === 'POST') {
        return Response.json(MOCK_SEMANTIC_BATCH_RESPONSE)
      }
      if (path === '/api/analytics/v1/perspective/virtual' && method === 'POST') {
        const override = virtualSliceOverrides?.(parsedBody)
        return Response.json(override ?? MOCK_VIRTUAL_SLICE)
      }
      if (path === '/api/analytics/v1/mosaic/query' && method === 'POST') {
        return Response.json(MOCK_MOSAIC_RESPONSE)
      }
      if (path === '/api/analytics/v1/benchmark/synthetic-table' && method === 'POST') {
        const parsedBench = recordBodySchema.safeParse(parsedBody)
        const reqRowCount = parsedBench.success && parsedBench.data.rowCount !== undefined
          ? parsedBench.data.rowCount
          : 100_000
        const reqVersion = parsedBench.success && parsedBench.data.version !== undefined
          ? parsedBench.data.version
          : '1.0.0'
        return Response.json({
          assetId: 'synthetic-benchmark-explorer',
          version: reqVersion,
          rowCount: reqRowCount,
          byteLength: 1_240_000,
          sha256: SAMPLE_SHA256,
          nature: 'simulated',
          classification: 'synthetic',
          durationMs: 112,
          cached: false,
        })
      }
      if (path === '/api/compute/v1/providers' && method === 'GET') {
        return Response.json(MOCK_COMPUTE_PROVIDERS)
      }
      if (path === '/api/compute/v1/jobs' && method === 'GET') {
        return Response.json(MOCK_COMPUTE_JOBS)
      }
      if (path === '/api/compute/v1/jobs/job-001/logs' && method === 'GET') {
        return Response.json(MOCK_COMPUTE_LOGS)
      }
      throw new Error(`Unexpected fetch: ${method} ${path}`)
    }))
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('renders all 6 sub-tabs cleanly including virtualPatientsSlot, exports inspector, and profiler/jobs', async () => {
    const user = userEvent.setup()
    renderDataStudio()

    // 1. Overview & Catalog
    expect(screen.getByTestId('data-studio-workspace')).toBeTruthy()
    expect(await screen.findByText('UCI Cleveland Heart Disease Cohort')).toBeTruthy()
    expect(screen.getByText('advisory')).toBeTruthy()

    // 2. Sources
    await user.click(screen.getByTestId('data-studio-tab-sources'))
    expect(await screen.findByTestId('data-studio-sources-tab')).toBeTruthy()
    expect(await screen.findByText('MIMIC-IV Demo 2.2 Local')).toBeTruthy()
    expect(screen.getByTestId('save-source-btn').hasAttribute('data-agent-confirm')).toBe(true)
    expect(screen.getByTestId('sync-source-btn-mimic-demo-local').hasAttribute('data-agent-confirm')).toBe(true)
    expect(screen.getByTestId('delete-source-btn-mimic-demo-local').hasAttribute('data-agent-confirm')).toBe(true)

    // 3. Virtual Patients (slot composition with zero cross-feature import)
    await user.click(screen.getByTestId('data-studio-tab-virtual-patients'))
    expect(await screen.findByTestId('mock-virtual-patient-studio')).toBeTruthy()

    // 4. Clinical Exports
    await user.click(screen.getByTestId('data-studio-tab-clinical-exports'))
    expect(await screen.findByTestId('data-studio-clinical-exports-tab')).toBeTruthy()
    expect(await screen.findByText('timeline.parquet')).toBeTruthy()
    expect(screen.getByText('CaseTruth stripped')).toBeTruthy()
    expect(screen.getByTestId('trigger-clinical-export-btn').hasAttribute('data-agent-confirm')).toBe(true)
    expect(screen.getByTestId('clinical-exports-refresh-btn').getAttribute('aria-label')).toBe('刷新列表')
    await user.click(screen.getByTestId('exports-mode-trajectories'))
    expect(await screen.findByText('events.parquet')).toBeTruthy()
    expect(screen.getByTestId('trigger-clinical-export-btn').hasAttribute('data-agent-confirm')).toBe(true)

    // 5. Explorer
    await user.click(screen.getByTestId('data-studio-tab-explorer'))
    expect(await screen.findByTestId('data-studio-explorer-tab')).toBeTruthy()

    // 6. Quality & Jobs
    await user.click(screen.getByTestId('data-studio-tab-quality-jobs'))
    expect(await screen.findByTestId('data-studio-quality-jobs-tab')).toBeTruthy()
    expect(await screen.findByTestId('profiler-columns-table')).toBeTruthy()
    expect(screen.getByText('IQR: 5')).toBeTruthy()
    expect(screen.getByText('identifier-column')).toBeTruthy()
    expect(await screen.findByTestId('compute-providers-strip')).toBeTruthy()
    expect(await screen.findByText(/Materializing open_uci_heart/)).toBeTruthy()
    expect(screen.getByTestId('publish-job-btn-job-001').hasAttribute('data-agent-confirm')).toBe(true)
  })

  it('switches across all 4 lazy-loaded Explorer engines and records telemetry samples for every engine', async () => {
    const user = userEvent.setup()
    renderDataStudio()

    await user.click(screen.getByTestId('data-studio-tab-explorer'))
    expect(await screen.findByTestId('data-studio-explorer-tab')).toBeTruthy()

    // Engine 1: Chart.js baseline
    expect(await screen.findByTestId('explorer-engine-chartjs')).toBeTruthy()
    await waitFor(() => {
      const row = document.querySelector('[data-engine-telemetry-row="chartjs"]')
      expect(Number(row?.getAttribute('data-sample-count') ?? '0')).toBeGreaterThanOrEqual(1)
    })

    // Engine 2: Vega-Lite
    await user.click(screen.getByTestId('explorer-engine-tab-vegalite'))
    expect(await screen.findByTestId('explorer-engine-vegalite')).toBeTruthy()
    await waitFor(() => {
      const row = document.querySelector('[data-engine-telemetry-row="vegalite"]')
      expect(Number(row?.getAttribute('data-sample-count') ?? '0')).toBeGreaterThanOrEqual(1)
    })

    // Engine 3: Perspective
    await user.click(screen.getByTestId('explorer-engine-tab-perspective'))
    expect(await screen.findByTestId('explorer-engine-perspective')).toBeTruthy()
    await waitFor(() => {
      const row = document.querySelector('[data-engine-telemetry-row="perspective"]')
      expect(Number(row?.getAttribute('data-sample-count') ?? '0')).toBeGreaterThanOrEqual(1)
    })

    // Engine 4: Mosaic (verifies sandboxEnforced: true)
    await user.click(screen.getByTestId('explorer-engine-tab-mosaic'))
    expect(await screen.findByTestId('explorer-engine-mosaic')).toBeTruthy()
    expect(await screen.findByTestId('mosaic-sandbox-badge')).toBeTruthy()
    expect(screen.getByTestId('mosaic-sandbox-badge').textContent).toContain('sandboxEnforced: true')
    await waitFor(() => {
      const row = document.querySelector('[data-engine-telemetry-row="mosaic"]')
      expect(Number(row?.getAttribute('data-sample-count') ?? '0')).toBeGreaterThanOrEqual(1)
    })

    // Select 1M tier and trigger synthetic benchmark button
    await user.click(screen.getByTestId('benchmark-row-count-select'))
    await user.click(await screen.findByRole('option', { name: '1M' }))
    await user.click(screen.getByTestId('generate-synthetic-benchmark-btn'))
    expect(await screen.findByTestId('synthetic-benchmark-success')).toBeTruthy()
    expect(screen.getByTestId('synthetic-benchmark-success').textContent).toContain('1,000,000 rows')
  })

  it('ChartJsExplorer preserves selected fields when toggling Virtual API <-> Semantic Batch', async () => {
    const user = userEvent.setup()
    renderDataStudio()

    await user.click(screen.getByTestId('data-studio-tab-explorer'))
    expect(await screen.findByTestId('explorer-engine-chartjs')).toBeTruthy()

    // Change Metric Y from default `age` to `cholesterol` and aggregate from `avg` to `sum`
    await user.click(screen.getByTestId('chartjs-y-select'))
    await user.click(await screen.findByRole('option', { name: 'cholesterol' }))
    await user.click(screen.getByTestId('chartjs-agg-select'))
    await user.click(await screen.findByRole('option', { name: 'sum' }))

    await waitFor(() => {
      expect(screen.getByTestId('chartjs-y-select').textContent).toContain('cholesterol')
      expect(screen.getByTestId('chartjs-agg-select').textContent).toContain('sum')
    })

    // Toggle to Semantic Batch and verify chosen yField + aggregate are preserved (not reset!)
    await user.click(screen.getByTestId('chartjs-source-semantic'))

    await waitFor(() => {
      const semanticCalls = recordedFetches.filter(f => f.path === '/api/analytics/v1/semantic/batch')
      expect(semanticCalls.length).toBeGreaterThanOrEqual(1)
      const latestBody = semanticBatchBodySchema.parse(semanticCalls[semanticCalls.length - 1]!.body)
      expect(latestBody.queries[0]!.dimensions).toEqual(['sex'])
      expect(latestBody.queries[0]!.measures[0]!.agg).toBe('sum')
      expect(latestBody.queries[0]!.measures[0]!.field).toBe('cholesterol')
    })

    expect(screen.getByTestId('chartjs-y-select').textContent).toContain('cholesterol')
    expect(screen.getByTestId('chartjs-agg-select').textContent).toContain('sum')

    // Toggle back to Virtual API and confirm fields remain preserved
    await user.click(screen.getByTestId('chartjs-source-virtual'))
    await waitFor(() => {
      expect(screen.getByTestId('chartjs-y-select').textContent).toContain('cholesterol')
      expect(screen.getByTestId('chartjs-agg-select').textContent).toContain('sum')
    })
  })

  it('VegaLiteExplorer pushes groupBy/aggregates server-side for bar/line, uses v6 status, and shows sampling badge for truncated scatter', async () => {
    const user = userEvent.setup()
    virtualSliceOverrides = body => {
      const parsed = virtualSliceBodySchema.safeParse(body)
      if (parsed.success && parsed.data.viewConfig.groupBy.length === 0) {
        return {
          ...MOCK_VIRTUAL_SLICE,
          truncated: true,
          totalRowsEstimate: 100_000,
        }
      }
      return null
    }

    renderDataStudio()
    await user.click(screen.getByTestId('data-studio-tab-explorer'))
    await user.click(screen.getByTestId('explorer-engine-tab-vegalite'))
    expect(await screen.findByTestId('explorer-engine-vegalite')).toBeTruthy()

    // In default bar mode, VegaLiteExplorer must send non-empty groupBy and aggregates server-side
    await waitFor(() => {
      const virtualCalls = recordedFetches.filter(f => f.path === '/api/analytics/v1/perspective/virtual')
      const barCall = virtualCalls.find(c => {
        const parsed = virtualSliceBodySchema.safeParse(c.body)
        return parsed.success && parsed.data.viewConfig.groupBy.length > 0 && parsed.data.viewConfig.aggregates.age === 'avg'
      })
      expect(barCall).toBeTruthy()
    })

    // Confirm Vega-Lite v6 compiled badge text
    expect(await screen.findByText(/Vega-Lite v6 compiled/)).toBeTruthy()

    // Switch to line mode: still sends server-side groupBy + aggregates
    await user.click(screen.getByTestId('vegalite-mark-line'))
    await waitFor(() => {
      const virtualCalls = recordedFetches.filter(f => f.path === '/api/analytics/v1/perspective/virtual')
      const latest = virtualSliceBodySchema.parse(virtualCalls[virtualCalls.length - 1]!.body)
      expect(latest.viewConfig.groupBy).toEqual(['sex'])
      expect(latest.viewConfig.aggregates).toEqual({ age: 'avg' })
    })

    // Switch to scatter (point) mode: fetches ungrouped raw rows (limit 500) and shows sampling badge when truncated
    await user.click(screen.getByTestId('vegalite-mark-point'))
    expect(await screen.findByTestId('vegalite-sampling-badge')).toBeTruthy()
    expect(screen.getByTestId('vegalite-sampling-badge').textContent).toContain('前 500 行抽样散点')
  })

  it('QualityJobsTab switches asset profile cleanly without stale Asset A shadowing Asset B and surfaces query errors', async () => {
    const user = userEvent.setup()
    renderDataStudio()

    await user.click(screen.getByTestId('data-studio-tab-quality-jobs'))
    expect(await screen.findByTestId('profiler-columns-table')).toBeTruthy()
    expect(screen.getByText('cholesterol')).toBeTruthy()

    // Run profile mutation on Asset A (open-uci-heart@1.0.0)
    await user.click(screen.getByTestId('run-asset-profile-btn'))
    await waitFor(() => {
      expect(recordedFetches.some(f => f.method === 'POST' && f.path === '/api/data/v1/profile/open-uci-heart')).toBe(true)
    })

    // Switch to Asset B (open-uci-heart@2.0.0): must show Asset B's column (`systolic_bp_v2`) and NOT stale Asset A (`cholesterol`)
    await user.click(screen.getByTestId('profiler-asset-select'))
    await user.click(await screen.findByRole('option', { name: /open-uci-heart@2\.0\.0/ }))

    expect(await screen.findByText('systolic_bp_v2')).toBeTruthy()
    expect(screen.queryByText('cholesterol')).toBeNull()

    // Verify destructive error alerts when profile, providers, and jobs queries fail
    cleanup()
    failRoutes.set('GET /api/data/v1/profile/open-uci-heart', { status: 500, message: 'DuckDB profile failed' })
    failRoutes.set('GET /api/compute/v1/providers', { status: 500, message: 'Providers offline' })
    failRoutes.set('GET /api/compute/v1/jobs', { status: 500, message: 'Job store unavailable' })

    renderDataStudio()
    await user.click(screen.getByTestId('data-studio-tab-quality-jobs'))
    expect(await screen.findByTestId('profiler-query-error')).toBeTruthy()
    expect(await screen.findByTestId('compute-providers-error')).toBeTruthy()
    expect(await screen.findByTestId('compute-jobs-error')).toBeTruthy()
  })

  it('OverviewCatalogTab hands off exact asset@version to Explorer and surfaces sync/policy mutation errors', async () => {
    const user = userEvent.setup()
    failRoutes.set('POST /api/data/v1/catalog/sync', { status: 500, message: 'Catalog scan failed' })
    failRoutes.set('PUT /api/data/v1/policy', { status: 403, message: 'Policy change denied' })

    renderDataStudio()
    expect(await screen.findByText('UCI Cleveland Heart Disease Cohort v2')).toBeTruthy()

    // Trigger failing sync & policy mutations and verify destructive alerts render
    await user.click(screen.getByTestId('catalog-sync-btn'))
    expect(await screen.findByTestId('catalog-sync-error')).toBeTruthy()

    await user.click(screen.getByTestId('policy-toggle-btn'))
    expect(await screen.findByTestId('policy-update-error')).toBeTruthy()

    // Click Open in Explorer on v2 row and confirm Explorer selects open-uci-heart@2.0.0
    const exploreButtons = screen.getAllByTestId('catalog-explore-btn-open-uci-heart')
    const v2Button = exploreButtons.find(btn => btn.getAttribute('data-asset-version') === '2.0.0')
    expect(v2Button).toBeTruthy()
    await user.click(v2Button!)

    expect(await screen.findByTestId('data-studio-explorer-tab')).toBeTruthy()
    await waitFor(() => {
      expect(screen.getByTestId('explorer-dataset-select').textContent).toContain('UCI Heart Catalog Parquet v2')
    })
  })

  it('SourcesTab and ClinicalExportsTab render destructive error alerts and enforce validation on Perspective empty filter', async () => {
    const user = userEvent.setup()
    failRoutes.set('DELETE /api/data/v1/sources/mimic-demo-local', { status: 409, message: 'Source still referenced' })
    failRoutes.set('GET /api/clinical-data/v1/records', { status: 500, message: 'Records store offline' })
    failRoutes.set('GET /api/clinical-data/v1/trajectories', { status: 500, message: 'Trajectories store offline' })

    renderDataStudio()

    // Sources delete mutation error alert
    await user.click(screen.getByTestId('data-studio-tab-sources'))
    expect(await screen.findByTestId('delete-source-btn-mimic-demo-local')).toBeTruthy()
    await user.click(screen.getByTestId('delete-source-btn-mimic-demo-local'))
    expect(await screen.findByTestId('source-delete-error')).toBeTruthy()

    // Clinical exports query error alerts
    await user.click(screen.getByTestId('data-studio-tab-clinical-exports'))
    expect(await screen.findByTestId('clinical-records-error')).toBeTruthy()
    expect(await screen.findByTestId('clinical-trajectories-error')).toBeTruthy()

    // Perspective empty filter value validation
    await user.click(screen.getByTestId('data-studio-tab-explorer'))
    await user.click(screen.getByTestId('explorer-engine-tab-perspective'))
    expect(await screen.findByTestId('perspective-add-filter-btn')).toBeTruthy()
    await user.click(screen.getByTestId('perspective-add-filter-btn'))
    expect(await screen.findByTestId('perspective-filter-error')).toBeTruthy()
  })

  it('ClinMeshMosaicSandboxConnector intercepts DESCRIBE/DESC metadata locally with zero server requests and emits Arrow IPC + telemetry', async () => {
    const completedEntries: Array<{ sql: string; rowCount: number; durationMs: number }> = []
    const connector = new ClinMeshMosaicSandboxConnector(
      { modelId: 'specialty_cardiovascular_cohort' },
      [
        { name: 'sex', type: 'string' },
        { name: 'age', type: 'number' },
        { name: 'has_diabetes', type: 'boolean' },
        { name: 'visit_date', type: 'date' },
      ],
      entry => completedEntries.push(entry),
    )

    // 1. Table-level DESC "dataset" must resolve locally with zero HTTP calls
    const tableDescBytes = await connector.query({ type: 'arrow', sql: 'DESC "dataset"' })
    expect(recordedFetches).toHaveLength(0)
    const tableDesc = tableFromIPC(tableDescBytes)
    expect(tableDesc.schema.fields.map(f => f.name)).toEqual([
      'column_name',
      'column_type',
      'null',
      'key',
      'default',
      'extra',
    ])
    const descRows = Array.from({ length: tableDesc.numRows }, (_, idx) => ({
      column_name: tableDesc.getChild('column_name')?.get(idx),
      column_type: tableDesc.getChild('column_type')?.get(idx),
    }))
    expect(descRows).toEqual([
      { column_name: 'sex', column_type: 'VARCHAR' },
      { column_name: 'age', column_type: 'DOUBLE' },
      { column_name: 'has_diabetes', column_type: 'BOOLEAN' },
      { column_name: 'visit_date', column_type: 'DATE' },
    ])

    // 2. Field-level DESC SELECT "age" AS "column" FROM "dataset" AS "source" must resolve DOUBLE locally
    const fieldDescBytes = await connector.query({
      type: 'arrow',
      sql: 'DESC SELECT "age" AS "column" FROM "dataset" AS "source"',
    })
    expect(recordedFetches).toHaveLength(0)
    const fieldDesc = tableFromIPC(fieldDescBytes)
    expect(fieldDesc.getChild('column_type')?.get(0)).toBe('DOUBLE')

    // 3. Aggregate DESC SELECT count(*) AS "column" ... must resolve DOUBLE locally
    const aggDescBytes = await connector.query({
      type: 'arrow',
      sql: 'DESC SELECT count(*) AS "column", * FROM "dataset" AS "source" GROUP BY ALL',
    })
    expect(recordedFetches).toHaveLength(0)
    const aggDesc = tableFromIPC(aggDescBytes)
    expect(aggDesc.getChild('column_type')?.get(0)).toBe('DOUBLE')

    // 4. Real SELECT query routes to /api/analytics/v1/mosaic/query and reports latency telemetry
    const selectBytes = await connector.query({
      type: 'arrow',
      sql: 'SELECT "sex", COUNT(*) AS cnt FROM dataset GROUP BY "sex"',
    })
    expect(selectBytes.byteLength).toBeGreaterThan(0)
    expect(recordedFetches.some(f => f.path === '/api/analytics/v1/mosaic/query')).toBe(true)
    expect(completedEntries).toHaveLength(1)
    expect(completedEntries[0]!.durationMs).toBeGreaterThan(0)
    expect(completedEntries[0]!.rowCount).toBe(2)
  })

  it('delivers Databricks Unity Catalog workflow (tree, sample, clinical profile, lineage, Table 1, research handoff) for non-admin doctors', async () => {
    const user = userEvent.setup()
    const onNavigate = vi.fn()
    useSpaceNavigationStore.getState().setPendingResearchStudySeed(null)

    const DOCTOR_SESSION: SessionContext = {
      ...ADMIN_SESSION,
      actor: {
        ...ADMIN_SESSION.actor,
        roleCode: 'outpatient-doctor',
      },
    }

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })

    render(
      <QueryClientProvider client={queryClient}>
        <DataStudioWorkspace
          locale="zh-CN"
          onNavigate={onNavigate}
          session={DOCTOR_SESSION}
          virtualPatientsSlot={<div data-testid="mock-virtual-patient-studio">Mock Slot</div>}
        />
      </QueryClientProvider>,
    )

    // 1. Left Databricks Unity Catalog tree + Asset Workbench Sample preview (zero admin lock)
    expect(await screen.findByTestId('databricks-catalog-tree')).toBeTruthy()
    expect(await screen.findByTestId('databricks-asset-workbench')).toBeTruthy()
    expect(await screen.findByTestId('asset-sample-preview-panel')).toBeTruthy()

    // 2. Switch to Schema & Quality (uses clinical /api/analytics/v1/datasets/:key/profile, no admin 403)
    await user.click(screen.getByTestId('asset-subtab-schema'))
    expect(await screen.findByTestId('asset-schema-quality-panel')).toBeTruthy()
    expect(await screen.findByText('cholesterol')).toBeTruthy()

    // 3. Switch to Lineage SVG graph
    await user.click(screen.getByTestId('asset-subtab-lineage'))
    expect(await screen.findByTestId('asset-lineage-graph')).toBeTruthy()

    // 4. Switch to Governance & Policy matrix
    await user.click(screen.getByTestId('asset-subtab-governance'))
    expect(await screen.findByTestId('asset-governance-policy-panel')).toBeTruthy()

    // 5. Explore & Table 1 renders automatic Table 1 card
    await user.click(screen.getByTestId('workbench-open-explorer-btn'))
    expect(await screen.findByTestId('clinical-table-one-card')).toBeTruthy()
    expect(screen.getByTestId('copy-table-one-tsv-btn')).toBeTruthy()

    // 6. Launch Research Study hands off seed and navigates to /research
    await user.click(screen.getByTestId('data-studio-tab-overview'))
    await user.click(await screen.findByTestId('workbench-launch-study-btn'))
    expect(onNavigate).toHaveBeenCalledWith('/research')
    expect(useSpaceNavigationStore.getState().pendingResearchStudySeed?.datasetKey).toBe('specialty_cardiovascular_cohort')
  })
})
