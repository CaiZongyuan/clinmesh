// @vitest-environment jsdom
import type { SessionContext } from '@clinmesh/contracts/his'
import {
  RESEARCH_CLINICAL_FIREWALL_NOTICE,
  type ResearchSourceConfig,
} from '@clinmesh/contracts/research'
import {
  PLAYBOOK_C_NHANES_ANALYSIS_SCRIPT,
  RESEARCH_APP_DRAFT_HANDOFF_SCHEMA_VERSION,
  RESEARCH_BUNDLE_SCHEMA_VERSION,
  RESEARCH_OPEN_ARTIFACT_HANDOFF_SCHEMA_VERSION,
  VERIFIER_GATE_CODES,
  type ResearchBundleArchiveResponse,
  type ResearchExperiment,
  type ResearchProject,
  type StudyFeasibilityReport,
} from '@clinmesh/contracts/research-studio'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ResearchIntelligenceWorkspace } from './research-intelligence-workspace.tsx'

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
  availableRoles: [{ roleCode: 'outpatient-doctor', roleDisplay: '门诊医生' }],
  workspace: {
    activeEpoch: 'epoch-1',
    scenarioId: 'demo',
    scenarioRunId: 'run-1',
    virtualDate: '2026-12-06',
    workspaceId: 'workspace-demo',
    workspaceName: '合成市立医院演示空间',
  },
} as unknown as SessionContext

const SAMPLE_CONFIG: ResearchSourceConfig = {
  pubmed: { enabled: true, hasApiKey: false },
  europePmc: { enabled: true, preferFullTextXml: true },
  openalex: { enabled: true },
  clinicalTrials: { enabled: true },
  preprints: { enabled: true, includeArxiv: true, includeBiorxiv: true, includeMedrxiv: true },
  zoteroLocal: { enabled: false, baseUrl: 'http://127.0.0.1:23119' },
  firecrawl: { enabled: false, allowedDomains: [], hasApiKey: false },
  guidelineCorpusAvailable: true,
  guidelineSourceCount: 58,
}

const SAMPLE_FEASIBILITY: StudyFeasibilityReport = {
  feasible: true,
  policyAllowed: true,
  blockingIssues: [],
  warnings: [],
  checkedAt: '2026-12-06T09:00:00Z',
  clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
  checks: [
    { code: 'DATA_USAGE_POLICY_CHECK', status: 'pass', message: '数据集通过 observed-research 策略校验。' },
    { code: 'REQUIRED_VARIABLES_CHECK', status: 'pass', message: '全部 6 项必需变量均已命中。' },
    { code: 'SURVEY_DESIGN_COLUMNS_CHECK', status: 'pass', message: '抽样权重/分层/PSU 列核验完整。' },
  ],
  datasetSummaries: [
    {
      assetId: 'nhanes-diabetes-ckd-2021-2023',
      version: '1.0.0',
      nature: 'observed',
      classification: 'public-deidentified',
      rowCount: 48,
      matchedVariables: ['LBXGH', 'eGFR', 'LBXSCR', 'WTMEC2YR', 'SDMVSTRA', 'SDMVPSU'],
      missingVariables: [],
    },
  ],
}

const SAMPLE_PROJECT: ResearchProject = {
  id: 'rproj-nhanes-1',
  workspaceId: 'workspace-demo',
  ownerId: 'actor-doctor-1',
  title: 'Playbook C: NHANES 糖尿病与肾功能加权研究',
  description: 'Survey-weighted NHANES diabetes & CKD study',
  studyDesign: 'cross-sectional-survey',
  status: 'draft',
  protocol: {
    title: 'Playbook C: NHANES 糖尿病与肾功能加权研究',
    researchQuestion: '纳入复杂抽样权重后糖尿病与 CKD 患病率差值？',
    studyDesign: 'cross-sectional-survey',
    dataMode: 'observed-only',
    datasetRefs: [
      {
        assetId: 'nhanes-diabetes-ckd-2021-2023',
        version: '1.0.0',
        alias: 'primary_cohort',
        role: 'primary',
      },
    ],
    exposureVariable: 'LBXGH',
    outcomeVariable: 'eGFR',
    covariates: ['LBXSCR', 'RIDAGEYR', 'RIAGENDR'],
    patientIdColumn: 'SEQN',
    surveyDesign: {
      weightColumn: 'WTMEC2YR',
      strataColumn: 'SDMVSTRA',
      psuColumn: 'SDMVPSU',
      required: true,
    },
    linkedPaperIds: [],
    linkedEvidenceIds: [],
  },
  feasibility: null,
  experimentCount: 0,
  clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
  createdAt: '2026-12-06T09:00:00Z',
  updatedAt: '2026-12-06T09:00:00Z',
}

const REPRO_HASH = 'a'.repeat(64)
const BUNDLE_HASH = 'b'.repeat(64)

const VERIFIED_EXPERIMENT: ResearchExperiment = {
  id: 'rexp-nhanes-1',
  workspaceId: 'workspace-demo',
  projectId: 'rproj-nhanes-1',
  experimentNumber: 1,
  title: 'NHANES 加权主分析',
  status: 'bundled',
  datasetLock: [
    {
      assetId: 'nhanes-diabetes-ckd-2021-2023',
      version: '1.0.0',
      alias: 'primary_cohort',
      role: 'primary',
      nature: 'observed',
      classification: 'public-deidentified',
    },
  ],
  analysisScript: 'WEIGHT_COL = "WTMEC2YR"\n# survey weighted',
  pyprojectToml: '[project]\nname = "clinmesh-research-bundle"\n',
  uvLock: 'version = 1\nrevision = 3\n',
  computeJobId: null,
  outputs: {
    metrics: [
      {
        key: 'weighted_ckd_prevalence_overall_pct',
        label: '总体加权 CKD 患病率',
        value: 26.4,
        unit: '%',
        ciLower: 19.2,
        ciUpper: 33.6,
        weighted: true,
      },
      {
        key: 'weighted_ckd_prevalence_diff_dm_vs_nondm_pct',
        label: '糖尿病组 vs 非糖尿病组加权 CKD 差值',
        value: 34.8,
        unit: 'pp',
        weighted: true,
      },
    ],
    subgroups: [
      {
        group: 'diabetes_hba1c_ge_6_5',
        n: 16,
        weightedN: 495_000,
        estimate: 49.2,
        se: 4.1,
        ciLower: 41.1,
        ciUpper: 57.3,
        unit: '%',
      },
      {
        group: 'non_diabetes_hba1c_lt_6_5',
        n: 32,
        weightedN: 1_010_000,
        estimate: 14.4,
        se: 2.8,
        ciLower: 8.9,
        ciUpper: 19.9,
        unit: '%',
      },
    ],
    summaryMarkdown: '# Playbook C Report',
    telemetry: {
      sourceRowCount: 48,
      analyticRowCount: 48,
      uniqueEntityCount: 48,
      duplicateEntityCount: 0,
      unitConflicts: [],
      featureColumns: ['LBXGH', 'LBXSCR'],
      futureLeakRowCount: 0,
      surveyWeightsApplied: true,
      surveyWeightColumnUsed: 'WTMEC2YR',
      surveyStrataColumnUsed: 'SDMVSTRA',
      surveyPsuColumnUsed: 'SDMVPSU',
    },
    primaryMetricsHash: REPRO_HASH,
    rerunMetricsHash: REPRO_HASH,
  },
  verification: {
    verifiedAt: '2026-12-06T09:10:00Z',
    layer1Passed: true,
    layer1Checks: VERIFIER_GATE_CODES.map(code => ({
      code,
      status: 'pass',
      blocking: false,
      message: `${code} passed`,
    })),
    layer2Review: {
      reviewedAt: '2026-12-06T09:10:01Z',
      modelId: 'clinmesh-isolated-methodology-reviewer-v1',
      isolatedContext: true,
      readOnlyVerified: true,
      verdict: 'pass-with-limitations',
      methodologyLimitations: ['横断面调查无法确立时间因果顺序。'],
      counterexamples: ['慢性肾病贫血可能干扰 HbA1c 读数。'],
      recommendations: ['补充空腹血糖敏感性分析。'],
    },
    overallPassed: true,
    clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
  },
  bundleAssetId: 'rbundle-rproj-nhanes-1-exp1',
  bundleVersion: '1.0.1',
  bundleBlobKey: 'research-bundles/workspace-demo/rbundle-rproj-nhanes-1-exp1/1.0.1/bbbb/manifest.json',
  bundleSha256: BUNDLE_HASH,
  reproducibilityHash: REPRO_HASH,
  clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
  createdBy: 'actor-doctor-1',
  createdAt: '2026-12-06T09:05:00Z',
  updatedAt: '2026-12-06T09:10:02Z',
}

const SAMPLE_BUNDLE_ARCHIVE: ResearchBundleArchiveResponse = {
  manifest: {
    schemaVersion: RESEARCH_BUNDLE_SCHEMA_VERSION,
    bundleAssetId: 'rbundle-rproj-nhanes-1-exp1',
    bundleVersion: '1.0.1',
    packKind: 'research-bundle',
    workspaceId: 'workspace-demo',
    projectId: 'rproj-nhanes-1',
    experimentId: 'rexp-nhanes-1',
    experimentNumber: 1,
    title: 'Playbook C: NHANES 糖尿病与肾功能加权研究 · Exp #1',
    studyDesign: 'cross-sectional-survey',
    reproducibilityHash: REPRO_HASH,
    bundleSha256: BUNDLE_HASH,
    datasetLock: VERIFIED_EXPERIMENT.datasetLock,
    files: [
      { path: 'study.json', sha256: '1'.repeat(64), byteLength: 120, mediaType: 'application/json' },
      { path: 'dataset.lock.json', sha256: '2'.repeat(64), byteLength: 90, mediaType: 'application/json' },
      { path: 'analysis.py', sha256: '3'.repeat(64), byteLength: 210, mediaType: 'text/x-python' },
      { path: 'pyproject.toml', sha256: '4'.repeat(64), byteLength: 80, mediaType: 'application/toml' },
      { path: 'uv.lock', sha256: '5'.repeat(64), byteLength: 64, mediaType: 'application/toml' },
      { path: 'outputs/metrics.json', sha256: '6'.repeat(64), byteLength: 320, mediaType: 'application/json' },
      { path: 'verification.json', sha256: '7'.repeat(64), byteLength: 420, mediaType: 'application/json' },
    ],
    layer1Passed: true,
    clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
    createdBy: 'actor-doctor-1',
    createdAt: '2026-12-06T09:10:02Z',
  },
  files: {
    'study.json': '{"projectId":"rproj-nhanes-1"}',
    'dataset.lock.json': '{"datasets":[{"assetId":"nhanes-diabetes-ckd-2021-2023"}]}',
    'analysis.py': 'WEIGHT_COL = "WTMEC2YR"\nprint("Playbook C Verified")',
    'pyproject.toml': '[project]\nname = "clinmesh-research-bundle"',
    'uv.lock': 'version = 1\nrevision = 3',
    'outputs/metrics.json': '{"weighted_ckd_prevalence_overall_pct": 26.4}',
    'verification.json': '{"layer1Passed": true, "overallPassed": true}',
    'manifest.json': '{"schemaVersion": "clinmesh.research-bundle.v1"}',
  },
  clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
}

describe('Research Studio Projects & Bundles UI (M6)', () => {
  it('supports Playbook C template creation, feasibility check, Two-Layer Verifier badges, BundleInspectorDrawer file switching, and Open Artifact + /apps handoffs', async () => {
    const user = userEvent.setup()
    const onNavigate = vi.fn()
    let projectsState: ResearchProject[] = []
    let experimentsState: ResearchExperiment[] = []

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method ?? 'GET').toUpperCase()

      if (url === '/api/research/v1/sources/config') {
        return new Response(JSON.stringify(SAMPLE_CONFIG), { status: 200 })
      }
      if (url === '/api/research/v1/topics') {
        return new Response(JSON.stringify({ topics: [] }), { status: 200 })
      }
      if (url === '/api/research/v1/papers') {
        return new Response(JSON.stringify({ papers: [] }), { status: 200 })
      }
      if (url === '/api/research/v1/evidence') {
        return new Response(JSON.stringify({ evidence: [], clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE }), { status: 200 })
      }
      if (url.startsWith('/api/research/v1/wiki')) {
        return new Response(JSON.stringify({ pages: [], clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE }), { status: 200 })
      }
      if (url === '/api/research/v1/projects' && method === 'GET') {
        return new Response(
          JSON.stringify({ projects: projectsState, clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE }),
          { status: 200 },
        )
      }
      if (url === '/api/research/v1/projects' && method === 'POST') {
        projectsState = [SAMPLE_PROJECT]
        return new Response(JSON.stringify(SAMPLE_PROJECT), { status: 201 })
      }
      if (url === '/api/research/v1/projects/rproj-nhanes-1' && method === 'GET') {
        return new Response(
          JSON.stringify({
            project: projectsState[0] ?? SAMPLE_PROJECT,
            experiments: experimentsState,
            models: [],
            clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
          }),
          { status: 200 },
        )
      }
      if (url === '/api/research/v1/projects/rproj-nhanes-1/feasibility' && method === 'POST') {
        projectsState = [{ ...SAMPLE_PROJECT, status: 'feasible', feasibility: SAMPLE_FEASIBILITY }]
        return new Response(JSON.stringify(SAMPLE_FEASIBILITY), { status: 200 })
      }
      if (url === '/api/research/v1/projects/rproj-nhanes-1/experiments' && method === 'POST') {
        const draftExp: ResearchExperiment = {
          ...VERIFIED_EXPERIMENT,
          status: 'draft',
          outputs: null,
          verification: null,
          bundleAssetId: null,
          bundleVersion: null,
          bundleBlobKey: null,
          bundleSha256: null,
          reproducibilityHash: null,
        }
        experimentsState = [draftExp]
        projectsState = [{ ...projectsState[0]!, experimentCount: 1 }]
        return new Response(JSON.stringify(draftExp), { status: 201 })
      }
      if (url === '/api/research/v1/experiments/rexp-nhanes-1/verify-and-bundle' && method === 'POST') {
        experimentsState = [VERIFIED_EXPERIMENT]
        projectsState = [{ ...projectsState[0]!, status: 'verified', experimentCount: 1 }]
        return new Response(
          JSON.stringify({
            experiment: VERIFIED_EXPERIMENT,
            verification: VERIFIED_EXPERIMENT.verification,
            bundlePublished: true,
            bundleManifest: SAMPLE_BUNDLE_ARCHIVE.manifest,
            clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
          }),
          { status: 200 },
        )
      }
      if (url === '/api/research/v1/experiments/rexp-nhanes-1/bundle' && method === 'GET') {
        return new Response(JSON.stringify(SAMPLE_BUNDLE_ARCHIVE), { status: 200 })
      }
      if (url === '/api/research/v1/experiments/rexp-nhanes-1/handoff/open-artifact' && method === 'POST') {
        return new Response(
          JSON.stringify({
            schemaVersion: RESEARCH_OPEN_ARTIFACT_HANDOFF_SCHEMA_VERSION,
            sourceBundleAssetId: SAMPLE_BUNDLE_ARCHIVE.manifest.bundleAssetId,
            sourceBundleVersion: SAMPLE_BUNDLE_ARCHIVE.manifest.bundleVersion,
            sourceProjectId: 'rproj-nhanes-1',
            sourceExperimentId: 'rexp-nhanes-1',
            title: 'Playbook C Report',
            artifactType: 'research-report',
            readOnlyHandoff: true,
            promptSummary: '已基于不可变复现包生成 Open Artifact 报告载荷。',
            markdownReport: '# Playbook C Report',
            structuredMetrics: VERIFIED_EXPERIMENT.outputs!.metrics,
            openuiReport: { title: 'Playbook C' },
            clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
          }),
          { status: 200 },
        )
      }
      if (url === '/api/research/v1/experiments/rexp-nhanes-1/handoff/app-draft' && method === 'POST') {
        return new Response(
          JSON.stringify({
            schemaVersion: RESEARCH_APP_DRAFT_HANDOFF_SCHEMA_VERSION,
            sourceBundleAssetId: SAMPLE_BUNDLE_ARCHIVE.manifest.bundleAssetId,
            sourceBundleVersion: SAMPLE_BUNDLE_ARCHIVE.manifest.bundleVersion,
            sourceProjectId: 'rproj-nhanes-1',
            sourceExperimentId: 'rexp-nhanes-1',
            suggestedSlug: 'research-cross-sectional-survey-1',
            title: 'Playbook C（科研转译看板草稿）',
            description: '只读专病分析草稿',
            targetRoute: '/apps',
            readOnlyHandoff: true,
            appManifestDraft: { schemaVersion: 'clinmesh.app.v1' },
            clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
          }),
          { status: 200 },
        )
      }

      return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: url } }), { status: 404 })
    })

    renderWithQuery(
      <ResearchIntelligenceWorkspace
        locale="zh-CN"
        onNavigate={onNavigate}
        session={DEMO_SESSION}
      />,
    )

    // Switch to the new Projects & Bundles tab
    await user.click(screen.getByTestId('research-tab-projects'))
    await waitFor(() => {
      expect(screen.getByTestId('research-projects-studio-tab')).toBeTruthy()
    })

    // One-click load Playbook C NHANES template & create project
    await user.click(screen.getByTestId('load-playbook-c-template-btn'))
    await user.click(screen.getByTestId('create-research-project-btn'))

    await waitFor(() => {
      expect(screen.getByTestId('project-card-rproj-nhanes-1')).toBeTruthy()
    })
    // Verify the UI uses the exact shared runnable Playbook C CLI script
    const scriptTextarea = screen.getByTestId('new-experiment-script-textarea')
    expect((scriptTextarea as HTMLTextAreaElement).value).toBe(PLAYBOOK_C_NHANES_ANALYSIS_SCRIPT)
    expect((scriptTextarea as HTMLTextAreaElement).value).toContain('argparse')
    expect((scriptTextarea as HTMLTextAreaElement).value).toContain('--input')
    expect((scriptTextarea as HTMLTextAreaElement).value).toContain('--output')
    expect((scriptTextarea as HTMLTextAreaElement).value).toContain('egfr_ckd_epi_2021')

    // Delete button carries data-agent-confirm guard
    expect(screen.getByTestId('delete-project-btn-rproj-nhanes-1').hasAttribute('data-agent-confirm')).toBe(true)

    // Run feasibility check
    await user.click(screen.getByTestId('run-feasibility-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('feasibility-report-panel')).toBeTruthy()
    })
    expect(screen.getByText('可行性通过')).toBeTruthy()
    expect(screen.getByText('Policy Gateway 放行')).toBeTruthy()

    // Register experiment & verify + publish immutable Research Bundle
    await user.click(screen.getByTestId('create-experiment-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('verify-and-bundle-btn-rexp-nhanes-1')).toBeTruthy()
    })
    // Publish button carries data-agent-confirm guard
    expect(screen.getByTestId('verify-and-bundle-btn-rexp-nhanes-1').hasAttribute('data-agent-confirm')).toBe(true)

    await user.click(screen.getByTestId('verify-and-bundle-btn-rexp-nhanes-1'))
    await waitFor(() => {
      expect(screen.getByTestId('verifier-report-section')).toBeTruthy()
    })

    // All 8 Layer 1 deterministic gates + Layer 2 isolated reviewer + KPI results visible
    for (const code of VERIFIER_GATE_CODES) {
      expect(screen.getByTestId(`verifier-gate-${code}`)).toBeTruthy()
    }
    expect(screen.getByTestId('verifier-layer2-review-card')).toBeTruthy()
    expect(screen.getByTestId('experiment-results-summary')).toBeTruthy()
    expect(screen.getByText('总体加权 CKD 患病率')).toBeTruthy()

    // Open read-only BundleInspectorDrawer
    await user.click(screen.getByTestId('open-bundle-drawer-btn-rexp-nhanes-1'))
    await waitFor(() => {
      expect(screen.getByTestId('bundle-inspector-drawer')).toBeTruthy()
      expect(screen.getByTestId('bundle-drawer-asset-ref').textContent).toBe('rbundle-rproj-nhanes-1-exp1@1.0.1')
    })

    // Switch file tab to uv.lock
    await user.click(screen.getByTestId('bundle-file-tab-uv-lock'))
    await waitFor(() => {
      expect(screen.getByText(/revision = 3/)).toBeTruthy()
    })

    // Trigger optional Open Artifact & /apps draft handoffs
    await user.click(screen.getByTestId('handoff-open-artifact-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('open-artifact-handoff-preview')).toBeTruthy()
    })
    await user.click(screen.getByTestId('handoff-app-draft-btn'))
    await waitFor(() => {
      expect(screen.getByTestId('app-draft-handoff-preview')).toBeTruthy()
    })
  })

  it('H9: derives feasibility from query cache without stale lastFeasibility and loads bundle archive via TanStack Query with AbortSignal', async () => {
    const user = userEvent.setup()
    const secondProject: ResearchProject = {
      ...SAMPLE_PROJECT,
      id: 'rproj-second-2',
      title: 'Second Unchecked Study',
      status: 'draft',
      feasibility: null,
      experimentCount: 0,
    }
    const firstProjectWithFeas: ResearchProject = {
      ...SAMPLE_PROJECT,
      status: 'feasible',
      feasibility: SAMPLE_FEASIBILITY,
      experimentCount: 1,
    }
    let bundleFetchSignalSeen = false

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method ?? 'GET').toUpperCase()

      if (url === '/api/research/v1/sources/config') {
        return new Response(JSON.stringify(SAMPLE_CONFIG), { status: 200 })
      }
      if (url === '/api/research/v1/topics') {
        return new Response(JSON.stringify({ topics: [] }), { status: 200 })
      }
      if (url === '/api/research/v1/papers') {
        return new Response(JSON.stringify({ papers: [] }), { status: 200 })
      }
      if (url === '/api/research/v1/evidence') {
        return new Response(JSON.stringify({ evidence: [], clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE }), { status: 200 })
      }
      if (url.startsWith('/api/research/v1/wiki')) {
        return new Response(JSON.stringify({ pages: [], clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE }), { status: 200 })
      }
      if (url === '/api/research/v1/projects' && method === 'GET') {
        return new Response(
          JSON.stringify({
            projects: [firstProjectWithFeas, secondProject],
            clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
          }),
          { status: 200 },
        )
      }
      if (url === '/api/research/v1/projects/rproj-nhanes-1' && method === 'GET') {
        return new Response(
          JSON.stringify({
            project: firstProjectWithFeas,
            experiments: [VERIFIED_EXPERIMENT],
            models: [],
            clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
          }),
          { status: 200 },
        )
      }
      if (url === '/api/research/v1/projects/rproj-second-2' && method === 'GET') {
        return new Response(
          JSON.stringify({
            project: secondProject,
            experiments: [],
            models: [],
            clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
          }),
          { status: 200 },
        )
      }
      if (url === '/api/research/v1/experiments/rexp-nhanes-1/bundle' && method === 'GET') {
        bundleFetchSignalSeen = init?.signal instanceof AbortSignal
        return new Response(JSON.stringify(SAMPLE_BUNDLE_ARCHIVE), { status: 200 })
      }
      return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: url } }), { status: 404 })
    })

    renderWithQuery(
      <ResearchIntelligenceWorkspace locale="zh-CN" session={DEMO_SESSION} />,
    )

    await user.click(screen.getByTestId('research-tab-projects'))
    await waitFor(() => {
      expect(screen.getByTestId('feasibility-report-panel')).toBeTruthy()
    })

    // Open bundle drawer and confirm AbortSignal passed through TanStack Query
    await user.click(screen.getByTestId('open-bundle-drawer-btn-rexp-nhanes-1'))
    await waitFor(() => {
      expect(screen.getByTestId('bundle-drawer-asset-ref').textContent).toBe('rbundle-rproj-nhanes-1-exp1@1.0.1')
    })
    expect(bundleFetchSignalSeen).toBe(true)

    // Close drawer and switch to second project (feasibility: null) -> NO stale feasibility panel!
    await user.keyboard('{Escape}')
    await user.click(screen.getByTestId('select-project-btn-rproj-second-2'))
    await waitFor(() => {
      expect(screen.queryByTestId('feasibility-report-panel')).toBeNull()
    })
  })
})
