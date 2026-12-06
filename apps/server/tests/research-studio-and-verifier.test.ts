import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { clinMeshAssetManifestSchema, clinMeshDataContractSchema } from '@clinmesh/contracts/data-foundation'
import { RESEARCH_CLINICAL_FIREWALL_NOTICE } from '@clinmesh/contracts/research'
import {
  experimentOutputPayloadSchema,
  listResearchModelsResponseSchema,
  listResearchProjectsResponseSchema,
  researchAppDraftHandoffResponseSchema,
  researchBundleArchiveResponseSchema,
  researchExperimentSchema,
  researchModelRegistryEntrySchema,
  researchOpenArtifactHandoffResponseSchema,
  researchProjectDetailResponseSchema,
  researchProjectSchema,
  studyFeasibilityReportSchema,
  verifyAndBundleExperimentResponseSchema,
} from '@clinmesh/contracts/research-studio'
import { LocalFsBlobStore } from '@clinmesh/data-foundation/storage'
import type { ConversationId } from '@earendil-works/pi-durable'
import { afterEach, describe, expect, it } from 'vitest'
import {
  applyMigrations,
  DomainEventBus,
  openClinMeshDatabase,
  OutboxHandlerRegistry,
  PortRegistry,
  type ActorContext,
  type ClinMeshDatabase,
} from '../src/kernel/index.ts'
import {
  createResearchStudioToolsBundle,
  RESEARCH_STUDIO_SYSTEM_PROMPT_GUIDANCE,
  type AgentResearchStudioToolBridgePort,
} from '../src/modules/agent-runtime/application/research-studio-tools.ts'
import { DataGovernanceService } from '../src/modules/data-governance/index.ts'
import { DATA_GOVERNANCE_PORT } from '../src/modules/data-governance/ports.ts'
import type { HospitalCatalogPort } from '../src/modules/hospital-catalog/ports.ts'
import { IdentityError, IDENTITY_PORT, type IdentityPort } from '../src/modules/identity/ports.ts'
import {
  buildPlaybookCNhanesProtocol,
  computeMetricsReproducibilityHash,
  createResearchModule,
  createResearchRouter,
  DEFAULT_RESEARCH_PYPROJECT_TOML,
  DEFAULT_RESEARCH_UV_LOCK,
  deriveBundleClassificationAndNature,
  evaluateLayer1DeterministicGates,
  executeLockedResearchScriptTwice,
  inspectScriptForSurveyWeightUsage,
  parseCsvTextToRows,
  PLAYBOOK_C_NHANES_ANALYSIS_SCRIPT,
  RESEARCH_MODULE_METADATA,
  RESEARCH_PORT,
  ResearchBundleService,
  ResearchIntelligenceService,
  validateResearchUvProjectConfig,
  type IsolatedResearchReviewInput,
  type IsolatedResearchReviewerLlmPort,
} from '../src/modules/research/index.ts'
import { withDuckDbConnection } from '@clinmesh/data-foundation/lakehouse'

const tempDirs: string[] = []
const openDbs: ClinMeshDatabase[] = []
const openDataGovs: DataGovernanceService[] = []

afterEach(async () => {
  for (const dg of openDataGovs.splice(0)) dg.close()
  for (const db of openDbs.splice(0)) db.close()
  await Promise.all(tempDirs.splice(0).map(d => rm(d, { recursive: true, force: true })))
})

function makeActor(overrides: Partial<ActorContext> = {}): ActorContext {
  return {
    actorId: 'actor-doc-research-1',
    workspaceId: 'ws-research-studio',
    epoch: 'epoch-1',
    roleCode: 'outpatient-doctor',
    scenarioRunId: 'run-1',
    practitionerId: 'prac-1',
    practitionerRoleId: 'pr-1',
    ...overrides,
  }
}

function createTestIdentityPort(
  actorRef: { current: ActorContext | undefined },
  csrfRef: { trusted: boolean } = { trusted: true },
): IdentityPort {
  return {
    assertTrustedMutation: (headers: Headers) => {
      if (!csrfRef.trusted || headers.get('origin') === 'https://evil.example') {
        throw new IdentityError('CSRF_REJECTED', 'Untrusted cross-site mutation origin')
      }
    },
    resolveRequestActor: async () => actorRef.current,
  } as unknown as IdentityPort
}

function createMinimalHospitalCatalogStub(): HospitalCatalogPort {
  return {
    attachCatalogStore() {},
    registerPackPayloadResolver() {},
    getActivePack: () => ({ packId: 'cn-tertiary-general', version: '1.0.0' }),
  } as unknown as HospitalCatalogPort
}

/**
 * Generates a realistic 48-participant observed NHANES cohort fixture across
 * 4 strata (SDMVSTRA 150..153) x 2 PSUs (SDMVPSU 1..2) with survey weights (WTMEC2YR),
 * HbA1c (LBXGH), serum creatinine (LBXSCR), eGFR, age (RIDAGEYR), and sex (RIAGENDR).
 */
function buildNhanesCohortFixtureRows(): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = []
  let seqn = 109_200
  for (let stratum = 150; stratum <= 153; stratum += 1) {
    for (let psu = 1; psu <= 2; psu += 1) {
      for (let idx = 0; idx < 6; idx += 1) {
        seqn += 1
        const isDiabetic = idx < 2
        const hba1c = isDiabetic ? Number((6.9 + idx * 0.6 + (psu - 1) * 0.2).toFixed(2)) : Number((5.2 + idx * 0.18).toFixed(2))
        const hasCkd = isDiabetic ? (idx === 0 || (stratum % 2 === 0 && psu === 1)) : (idx === 5 && stratum === 150)
        const egfr = hasCkd ? Number((44.5 + idx * 1.5).toFixed(1)) : Number((86.0 - idx * 2.1).toFixed(1))
        const scr = hasCkd ? Number((1.65 + idx * 0.08).toFixed(2)) : Number((0.88 + idx * 0.04).toFixed(2))
        const weight = 24_500 + (stratum - 150) * 3_100 + psu * 1_450 + idx * 420
        rows.push({
          SEQN: seqn,
          WTMEC2YR: weight,
          SDMVSTRA: stratum,
          SDMVPSU: psu,
          LBXGH: hba1c,
          LBXSCR: scr,
          eGFR: egfr,
          RIDAGEYR: 42 + idx * 5 + (stratum - 150) * 2,
          RIAGENDR: (idx + psu) % 2 === 0 ? 1 : 2,
        })
      }
    }
  }
  return rows
}

async function setupStudioHarness(options?: {
  readonly layer2Reviewer?: IsolatedResearchReviewerLlmPort
}) {
  const dir = await mkdtemp(join(tmpdir(), 'clinmesh-research-m6-'))
  tempDirs.push(dir)
  await mkdir(join(dir, 'data'), { recursive: true })
  const db = openClinMeshDatabase({ databasePath: join(dir, 'clinmesh.sqlite'), busyTimeoutMs: 5_000 })
  openDbs.push(db)
  applyMigrations(db)

  const blobStore = new LocalFsBlobStore(join(dir, 'blobs'))
  const dataGovernance = new DataGovernanceService({
    repoRoot: dir,
    dataDir: join(dir, 'data'),
    runtimeDataDir: dir,
    catalogDatabasePath: join(dir, 'catalog.sqlite'),
    blobRootDir: blobStore.rootDir,
    hospitalCatalog: createMinimalHospitalCatalogStub(),
  })
  openDataGovs.push(dataGovernance)

  const nhanesRows = buildNhanesCohortFixtureRows()
  const nhanesJsonText = `${JSON.stringify(nhanesRows, null, 2)}\n`
  const nhanesBytes = new TextEncoder().encode(nhanesJsonText)
  const nhanesBlobKey = 'datasets/nhanes-diabetes-ckd-2021-2023/1.0.0/cohort.json'
  const nhanesMeta = await dataGovernance.blobStore.put(nhanesBlobKey, nhanesBytes, {
    contentType: 'application/json',
  })

  // Register observed NHANES dataset + DataContract in DataCatalogStore
  const nhanesManifest = clinMeshAssetManifestSchema.parse({
    schemaVersion: 'clinmesh.asset.v1',
    id: 'nhanes-diabetes-ckd-2021-2023',
    version: '1.0.0',
    category: 'research',
    packKind: 'dataset-package',
    title: 'CDC NHANES 2021-2023 Diabetes & CKD Observed Cohort',
    description: 'Public de-identified CDC NHANES survey-weighted cohort with WTMEC2YR, SDMVSTRA, SDMVPSU, LBXGH, LBXSCR, and eGFR.',
    classification: 'public-deidentified',
    origin: 'open-dataset',
    nature: 'observed',
    source: {
      publisher: 'CDC NCHS',
      sourceId: 'nhanes-2021-2023',
      retrievedAt: '2026-12-01T00:00:00Z',
    },
    license: {
      id: 'CC0-1.0',
      redistribution: true,
    },
    deidentification: {
      attestedBy: 'cdc-nchs-public-release',
      attestedAt: '2026-12-01T00:00:00Z',
      method: 'Public CDC NHANES de-identified release with masked variance units',
      noDirectIdentifiers: true,
    },
    storage: {
      format: 'json',
      uri: `blob://${nhanesBlobKey}`,
      sha256: nhanesMeta.sha256,
      byteLength: nhanesMeta.byteLength,
    },
    contractRef: 'nhanes-diabetes-ckd-contract@1.0.0',
    createdAt: '2026-12-01T00:00:00Z',
  })
  dataGovernance.catalog.registerAsset(nhanesManifest)

  dataGovernance.catalog.registerContract(
    clinMeshDataContractSchema.parse({
      schemaVersion: 'clinmesh.contract.v1',
      id: 'nhanes-diabetes-ckd-contract',
      version: '1.0.0',
      assetId: 'nhanes-diabetes-ckd-2021-2023',
      title: 'NHANES Diabetes & CKD Survey Schema',
      fields: [
        { name: 'SEQN', type: 'integer', required: true, nullable: false, derivation: 'observed' },
        { name: 'WTMEC2YR', type: 'number', required: true, nullable: false, derivation: 'observed' },
        { name: 'SDMVSTRA', type: 'integer', required: true, nullable: false, derivation: 'observed' },
        { name: 'SDMVPSU', type: 'integer', required: true, nullable: false, derivation: 'observed' },
        { name: 'LBXGH', type: 'number', required: true, nullable: true, derivation: 'observed' },
        { name: 'LBXSCR', type: 'number', required: true, nullable: true, derivation: 'observed' },
        { name: 'eGFR', type: 'number', required: true, nullable: true, derivation: 'derived' },
        { name: 'RIDAGEYR', type: 'integer', required: true, nullable: false, derivation: 'observed' },
        { name: 'RIAGENDR', type: 'integer', required: true, nullable: false, derivation: 'observed' },
      ],
      qualityRules: [],
    }),
  )

  // Register a simulated synthetic dataset (MUST be blocked by Policy Guard 4 in observed research!)
  const simBytes = new TextEncoder().encode(JSON.stringify([{ SEQN: 1, LBXGH: 7.2, eGFR: 55 }]))
  const simMeta = await dataGovernance.blobStore.put('datasets/demo-synthetic-cohort/1.0.0/cohort.json', simBytes)
  dataGovernance.catalog.registerAsset(
    clinMeshAssetManifestSchema.parse({
      schemaVersion: 'clinmesh.asset.v1',
      id: 'demo-synthetic-cohort',
      version: '1.0.0',
      category: 'simulation',
      packKind: 'dataset-package',
      title: 'Synthetic Demo Diabetes Cohort',
      classification: 'synthetic',
      origin: 'authored-synthetic',
      nature: 'simulated',
      source: { publisher: 'clinmesh-demo', sourceId: 'sim-1', retrievedAt: '2026-12-01T00:00:00Z' },
      license: { id: 'CC0-1.0', redistribution: true },
      storage: {
        format: 'json',
        uri: 'blob://datasets/demo-synthetic-cohort/1.0.0/cohort.json',
        sha256: simMeta.sha256,
        byteLength: simMeta.byteLength,
      },
      createdAt: '2026-12-01T00:00:00Z',
    }),
  )

  const actorRef: { current: ActorContext | undefined } = { current: makeActor() }
  const csrfRef = { trusted: true }
  const identity = createTestIdentityPort(actorRef, csrfRef)
  const service = new ResearchIntelligenceService({
    database: db,
    dataGovernance,
    layer2Reviewer: options?.layer2Reviewer,
  })
  const router = createResearchRouter({ identity, research: service })

  return {
    dir,
    db,
    dataGovernance,
    service,
    router,
    actorRef,
    csrfRef,
    nhanesRows,
  }
}

function execUvAsync(args: readonly string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      'uv',
      [...args],
      { cwd, shell: false, timeout: 25_000, windowsHide: true },
      (error, stdout, stderr) => {
        if (error !== null) {
          rejectPromise(new Error(`uv failed: ${stderr || error.message}`))
          return
        }
        resolvePromise({ stdout, stderr })
      },
    )
  })
}

async function listTsFilesRecursive(dir: string): Promise<string[]> {
  const out: string[] = []
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...(await listTsFilesRecursive(full)))
    } else if (entry.isFile() && /\.tsx?$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

describe('M6 Research Studio, Immutable Research Bundle & Two-Layer Independent Verifier', () => {
  it('passes StudyFeasibilityService on observed NHANES cohort and blocks simulated synthetic cohort via Policy Guard 4', async () => {
    const { router } = await setupStudioHarness()

    // 1. Observed NHANES Playbook C project -> Feasibility PASSES
    const createRes = await router.request('/api/research/v1/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Playbook C: NHANES 糖尿病与肾功能加权研究',
        description: 'CDC NHANES 2021-2023 survey-weighted diabetes & CKD analysis',
        protocol: buildPlaybookCNhanesProtocol(),
      }),
    })
    expect(createRes.status).toBe(201)
    expect(createRes.headers.get('cache-control')).toBe('private, no-store')
    const project = researchProjectSchema.parse(await createRes.json())
    expect(project.clinicalFirewallNotice).toBe(RESEARCH_CLINICAL_FIREWALL_NOTICE)

    const feasRes = await router.request(`/api/research/v1/projects/${project.id}/feasibility`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(feasRes.status).toBe(200)
    const feas = studyFeasibilityReportSchema.parse(await feasRes.json())
    expect(feas.feasible).toBe(true)
    expect(feas.policyAllowed).toBe(true)
    expect(feas.blockingIssues).toEqual([])
    expect(feas.datasetSummaries[0]?.nature).toBe('observed')
    expect(feas.datasetSummaries[0]?.missingVariables).toEqual([])
    expect(feas.datasetSummaries[0]?.matchedVariables).toEqual(
      expect.arrayContaining(['LBXGH', 'eGFR', 'LBXSCR', 'WTMEC2YR', 'SDMVSTRA', 'SDMVPSU']),
    )

    // 2. Simulated synthetic cohort in observed research -> BLOCKED by Policy Guard 4!
    const simProjRes = await router.request('/api/research/v1/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Invalid Observed Study Using Simulated Cohort',
        protocol: {
          ...buildPlaybookCNhanesProtocol({ assetId: 'demo-synthetic-cohort', version: '1.0.0' }),
          surveyDesign: { required: false },
        },
      }),
    })
    expect(simProjRes.status).toBe(201)
    const simProj = researchProjectSchema.parse(await simProjRes.json())

    const simFeasRes = await router.request(`/api/research/v1/projects/${simProj.id}/feasibility`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(simFeasRes.status).toBe(200)
    const simFeas = studyFeasibilityReportSchema.parse(await simFeasRes.json())
    expect(simFeas.feasible).toBe(false)
    expect(simFeas.policyAllowed).toBe(false)
    expect(
      simFeas.checks.some(
        c => c.code === 'DATA_USAGE_POLICY_CHECK'
          && c.status === 'fail'
          && c.details?.reasonCode === 'POLICY_SIMULATED_IN_OBSERVED_RESEARCH_BLOCKED',
      ),
    ).toBe(true)
  })

  it('HARD BLOCKS bundle publishing (422 VERIFICATION_FAILED, ZERO BlobStore/Catalog writes) on Join Row-Inflation, Missing Survey Weight, Future Leak, Patient Split Leakage, and proves Layer 2 NEVER overrides Layer 1', async () => {
    // Inject a deliberately permissive Layer 2 reviewer that always returns 'pass' to prove Layer 2 NEVER overrides Layer 1!
    const permissiveLayer2: IsolatedResearchReviewerLlmPort = {
      modelId: 'mock-permissive-layer2-reviewer',
      reviewIsolatedReadOnly: async () => ({
        verdict: 'pass',
        methodologyLimitations: [],
        counterexamples: [],
        recommendations: [],
      }),
    }
    const { router, dataGovernance } = await setupStudioHarness({ layer2Reviewer: permissiveLayer2 })

    const projRes = await router.request('/api/research/v1/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Playbook C Failure Injection Suite',
        protocol: buildPlaybookCNhanesProtocol(),
      }),
    })
    const project = researchProjectSchema.parse(await projRes.json())

    const validMetrics = [
      { key: 'weighted_ckd_prevalence_overall_pct', label: 'CKD Prevalence', value: 22.5, unit: '%', weighted: true },
    ]
    const validHash = computeMetricsReproducibilityHash({ metrics: validMetrics, subgroups: [] })

    // ── Failure Injection A: Join Row-Inflation (analyticRowCount > sourceRowCount & duplicate SEQN) ──
    const expJoinRes = await router.request(`/api/research/v1/projects/${project.id}/experiments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Injected Join Row Inflation',
        analysisScript: PLAYBOOK_C_NHANES_ANALYSIS_SCRIPT,
      }),
    })
    const expJoin = researchExperimentSchema.parse(await expJoinRes.json())

    const joinVerifyRes = await router.request(`/api/research/v1/experiments/${expJoin.id}/verify-and-bundle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        executeLocalPython: false,
        runLayer2Review: true,
        publishBundle: true,
        outputOverride: {
          metrics: validMetrics,
          subgroups: [],
          summaryMarkdown: 'Injected join inflation test',
          telemetry: {
            sourceRowCount: 48,
            analyticRowCount: 96, // 2x row inflation!
            uniqueEntityCount: 48,
            duplicateEntityCount: 48,
            unitConflicts: [],
            featureColumns: ['LBXGH', 'LBXSCR'],
            futureLeakRowCount: 0,
            surveyWeightsApplied: true,
            surveyWeightColumnUsed: 'WTMEC2YR',
            surveyStrataColumnUsed: 'SDMVSTRA',
            surveyPsuColumnUsed: 'SDMVPSU',
          },
          primaryMetricsHash: validHash,
          rerunMetricsHash: validHash,
        },
      }),
    })
    expect(joinVerifyRes.status).toBe(422)
    const joinErrBody = (await joinVerifyRes.json()) as {
      error: { code: string; details: { verification: { layer1Passed: boolean; overallPassed: boolean; layer1Checks: Array<{ code: string; status: string }>; layer2Review?: { verdict: string } } } }
    }
    expect(joinErrBody.error.code).toBe('VERIFICATION_FAILED')
    expect(joinErrBody.error.details.verification.layer1Passed).toBe(false)
    expect(joinErrBody.error.details.verification.overallPassed).toBe(false)
    // Even though Layer 2 returned 'pass', overallPassed MUST remain false!
    expect(joinErrBody.error.details.verification.layer2Review?.verdict).toBe('pass')
    expect(
      joinErrBody.error.details.verification.layer1Checks.find(c => c.code === 'JOIN_ROW_INFLATION')?.status,
    ).toBe('fail')

    // ── Failure Injection B: Missing Survey Weight (unweighted code & output) ──
    const unweightedScript = `
# Simple unweighted mean ignoring NHANES sampling design
def run(rows):
    return sum(1 for r in rows if r["eGFR"] < 60) / len(rows)
`
    const expNoWeightRes = await router.request(`/api/research/v1/projects/${project.id}/experiments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Injected Missing Survey Weights',
        analysisScript: unweightedScript,
      }),
    })
    const expNoWeight = researchExperimentSchema.parse(await expNoWeightRes.json())

    const unweightedMetrics = [
      { key: 'ckd_prevalence_pct', label: 'Unweighted CKD Prevalence', value: 25.0, unit: '%', weighted: false },
    ]
    const unweightedHash = computeMetricsReproducibilityHash({ metrics: unweightedMetrics, subgroups: [] })

    const noWeightRes = await router.request(`/api/research/v1/experiments/${expNoWeight.id}/verify-and-bundle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        executeLocalPython: false,
        publishBundle: true,
        outputOverride: {
          metrics: unweightedMetrics,
          subgroups: [],
          summaryMarkdown: 'Unweighted analysis',
          telemetry: {
            sourceRowCount: 48,
            analyticRowCount: 48,
            uniqueEntityCount: 48,
            duplicateEntityCount: 0,
            unitConflicts: [],
            featureColumns: ['LBXGH'],
            futureLeakRowCount: 0,
            surveyWeightsApplied: false,
          },
          primaryMetricsHash: unweightedHash,
          rerunMetricsHash: unweightedHash,
        },
      }),
    })
    expect(noWeightRes.status).toBe(422)
    const noWeightErr = (await noWeightRes.json()) as {
      error: { code: string; details: { verification: { layer1Checks: Array<{ code: string; status: string }> } } }
    }
    expect(noWeightErr.error.code).toBe('VERIFICATION_FAILED')
    expect(
      noWeightErr.error.details.verification.layer1Checks.find(c => c.code === 'NHANES_SURVEY_WEIGHT_REQUIRED')?.status,
    ).toBe('fail')

    // ── Failure Injection C: Future-Time Leak + Patient Split Leakage + Unit Conflict + Hash Mismatch ──
    const expMultiFailRes = await router.request(`/api/research/v1/projects/${project.id}/experiments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Injected Future Leak + Split Leakage + Unit Conflict + Hash Mismatch',
        analysisScript: PLAYBOOK_C_NHANES_ANALYSIS_SCRIPT,
      }),
    })
    const expMultiFail = researchExperimentSchema.parse(await expMultiFailRes.json())

    const multiFailRes = await router.request(`/api/research/v1/experiments/${expMultiFail.id}/verify-and-bundle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        executeLocalPython: false,
        publishBundle: true,
        outputOverride: {
          metrics: validMetrics,
          subgroups: [],
          summaryMarkdown: 'Multi-failure injection',
          telemetry: {
            sourceRowCount: 48,
            analyticRowCount: 48,
            uniqueEntityCount: 48,
            duplicateEntityCount: 0,
            unitConflicts: [{ variable: 'LBXSCR', observedUnits: ['mg/dL', 'umol/L'], expectedUnit: 'mg/dL' }],
            featureColumns: ['LBXGH', 'post_outcome_dialysis_flag'],
            futureLeakRowCount: 3,
            splitPatientIds: {
              train: ['SEQN-1', 'SEQN-2', 'SEQN-3'],
              val: ['SEQN-3', 'SEQN-4'], // SEQN-3 overlaps train & val!
              test: ['SEQN-2', 'SEQN-5'], // SEQN-2 overlaps train & test!
            },
            surveyWeightsApplied: true,
            surveyWeightColumnUsed: 'WTMEC2YR',
            surveyStrataColumnUsed: 'SDMVSTRA',
            surveyPsuColumnUsed: 'SDMVPSU',
          },
          primaryMetricsHash: validHash,
          rerunMetricsHash: '0'.repeat(64), // Mismatch!
        },
      }),
    })
    expect(multiFailRes.status).toBe(422)
    const multiErr = (await multiFailRes.json()) as {
      error: { details: { verification: { layer1Checks: Array<{ code: string; status: string }> } } }
    }
    const gateMap = new Map(multiErr.error.details.verification.layer1Checks.map(c => [c.code, c.status]))
    expect(gateMap.get('UNIT_AND_CODE_CONSISTENCY')).toBe('fail')
    expect(gateMap.get('AVAILABLE_AT_FUTURE_LEAK')).toBe('fail')
    expect(gateMap.get('PATIENT_SPLIT_LEAKAGE')).toBe('fail')
    expect(gateMap.get('FIXED_SNAPSHOT_REPRODUCIBILITY_HASH')).toBe('fail')

    // Assert ZERO Research Bundles were written to BlobStore or DataCatalogStore!
    const bundleBlobs = await dataGovernance.blobStore.list('research-bundles/')
    expect(bundleBlobs).toHaveLength(0)
    const catalogBundles = dataGovernance.catalog.listAssets({ packKind: 'research-bundle' })
    expect(catalogBundles).toHaveLength(0)
  })

  it('executes Playbook C via uv run --locked, passes all Layer 1 gates + Layer 2 isolated read-only review, publishes immutable Research Bundle, and reproduces bit-for-bit in a fresh empty temp directory', async () => {
    const capturedReviewerInputs: IsolatedResearchReviewInput[] = []
    const spyIsolatedReviewer: IsolatedResearchReviewerLlmPort = {
      modelId: 'isolated-claude-readonly-spy',
      reviewIsolatedReadOnly: async (input) => {
        capturedReviewerInputs.push(input)
        return {
          verdict: 'pass-with-limitations',
          methodologyLimitations: ['Cross-sectional NHANES survey cannot establish temporal causality.'],
          counterexamples: ['Anemia in advanced CKD may alter HbA1c independently of glycemia.'],
          recommendations: ['Confirm findings with fasting plasma glucose sensitivity analysis.'],
        }
      },
    }

    const { router, dataGovernance, nhanesRows, actorRef } = await setupStudioHarness({
      layer2Reviewer: spyIsolatedReviewer,
    })

    // 1. Create Playbook C project
    const projRes = await router.request('/api/research/v1/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Playbook C: NHANES 糖尿病与肾功能加权主分析',
        description: 'End-to-end verified survey-weighted study with uv --locked reproducibility',
        protocol: buildPlaybookCNhanesProtocol(),
      }),
    })
    expect(projRes.status).toBe(201)
    const project = researchProjectSchema.parse(await projRes.json())

    // 2. Create experiment with PLAYBOOK_C_NHANES_ANALYSIS_SCRIPT
    const expRes = await router.request(`/api/research/v1/projects/${project.id}/experiments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Exp #1 NHANES Survey-Weighted Primary Analysis',
        analysisScript: PLAYBOOK_C_NHANES_ANALYSIS_SCRIPT,
      }),
    })
    expect(expRes.status).toBe(201)
    const experiment = researchExperimentSchema.parse(await expRes.json())

    // 3. Verify & publish immutable Research Bundle via REAL local uv run --locked execution!
    const verifyRes = await router.request(`/api/research/v1/experiments/${experiment.id}/verify-and-bundle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        executeLocalPython: true,
        runLayer2Review: true,
        publishBundle: true,
        bundleVersion: '1.0.0',
      }),
    })
    expect(verifyRes.status).toBe(200)
    const verified = verifyAndBundleExperimentResponseSchema.parse(await verifyRes.json())

    expect(verified.bundlePublished).toBe(true)
    expect(verified.verification.layer1Passed).toBe(true)
    expect(verified.verification.overallPassed).toBe(true)
    expect(verified.verification.layer1Checks).toHaveLength(8)
    for (const check of verified.verification.layer1Checks) {
      expect(check.status, `Layer 1 gate ${check.code} should pass`).toBe('pass')
    }

    // Verify Layer 2 isolated read-only invariants (ZERO conversation history, ZERO raw rows!)
    expect(verified.verification.layer2Review?.isolatedContext).toBe(true)
    expect(verified.verification.layer2Review?.readOnlyVerified).toBe(true)
    expect(capturedReviewerInputs).toHaveLength(1)
    const reviewerInput = capturedReviewerInputs[0]!
    expect(Object.keys(reviewerInput).toSorted()).toEqual([
      'analysisCodeSummary',
      'datasetLock',
      'layer1Checks',
      'protocol',
      'sanitizedAggregateMetrics',
      'subgroups',
    ])
    expect(JSON.stringify(reviewerInput)).not.toContain('109201') // No individual SEQN patient row!

    // Verify immutable Research Bundle registered in DataCatalogStore with packKind='research-bundle'
    const manifest = verified.bundleManifest!
    expect(manifest.packKind).toBe('research-bundle')
    expect(manifest.schemaVersion).toBe('clinmesh.research-bundle.v1')
    expect(manifest.layer1Passed).toBe(true)
    const catalogAsset = dataGovernance.catalog.getAsset(manifest.bundleAssetId, manifest.bundleVersion)
    expect(catalogAsset).toBeDefined()
    expect(catalogAsset?.manifest.packKind).toBe('research-bundle')
    expect(catalogAsset?.manifest.storage.uri).toMatch(/^blob:\/\/research-bundles\//)

    // Verify 409 immutability conflict when attempting to republish same version with modified metrics!
    const conflictRes = await router.request(`/api/research/v1/experiments/${experiment.id}/verify-and-bundle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        executeLocalPython: false,
        publishBundle: true,
        bundleVersion: '1.0.0',
        outputOverride: {
          ...verified.experiment.outputs!,
          metrics: [
            ...verified.experiment.outputs!.metrics,
            { key: 'tampered_extra_metric', label: 'Extra', value: 99, weighted: true },
          ],
          primaryMetricsHash: computeMetricsReproducibilityHash({
            metrics: [
              ...verified.experiment.outputs!.metrics,
              { key: 'tampered_extra_metric', label: 'Extra', value: 99, weighted: true },
            ],
            subgroups: verified.experiment.outputs!.subgroups,
          }),
          rerunMetricsHash: computeMetricsReproducibilityHash({
            metrics: [
              ...verified.experiment.outputs!.metrics,
              { key: 'tampered_extra_metric', label: 'Extra', value: 99, weighted: true },
            ],
            subgroups: verified.experiment.outputs!.subgroups,
          }),
        },
      }),
    })
    expect(conflictRes.status).toBe(409)

    // 4. Download full Research Bundle via HTTP & verify ALL 10 files exist!
    const bundleRes = await router.request(`/api/research/v1/experiments/${experiment.id}/bundle`)
    expect(bundleRes.status).toBe(200)
    const archive = researchBundleArchiveResponseSchema.parse(await bundleRes.json())
    expect(Object.keys(archive.files)).toEqual(
      expect.arrayContaining([
        'study.json',
        'dataset.lock.json',
        'analysis.py',
        'pyproject.toml',
        'uv.lock',
        'outputs/metrics.json',
        'outputs/summary.md',
        'outputs/openui-report.json',
        'verification.json',
        'manifest.json',
      ]),
    )

    // 5. REAL REPRODUCIBILITY TEST: extract downloaded bundle to a brand-new empty temp dir & execute `uv run --locked`!
    const freshReproDir = await mkdtemp(join(tmpdir(), 'clinmesh-repro-empty-'))
    tempDirs.push(freshReproDir)
    await writeFile(join(freshReproDir, 'analysis.py'), archive.files['analysis.py']!, 'utf8')
    await writeFile(join(freshReproDir, 'pyproject.toml'), archive.files['pyproject.toml']!, 'utf8')
    await writeFile(join(freshReproDir, 'uv.lock'), archive.files['uv.lock']!, 'utf8')
    await writeFile(join(freshReproDir, 'dataset.lock.json'), archive.files['dataset.lock.json']!, 'utf8')
    await writeFile(join(freshReproDir, 'dataset.json'), `${JSON.stringify(nhanesRows, null, 2)}\n`, 'utf8')

    await execUvAsync(
      [
        'run',
        '--locked',
        '--offline',
        '--project',
        freshReproDir,
        'python',
        join(freshReproDir, 'analysis.py'),
        '--input',
        join(freshReproDir, 'dataset.json'),
        '--output',
        join(freshReproDir, 'outputs', 'repro-metrics.json'),
      ],
      freshReproDir,
    )

    const reproRaw = JSON.parse(
      await readFile(join(freshReproDir, 'outputs', 'repro-metrics.json'), 'utf8'),
    ) as unknown
    const reproOutputs = experimentOutputPayloadSchema.parse(reproRaw)
    const reproHash = computeMetricsReproducibilityHash(reproOutputs)
    expect(reproOutputs.primaryMetricsHash).toBe(manifest.reproducibilityHash)
    expect(reproHash).toBe(manifest.reproducibilityHash)

    // 6. Verify read-only handoffs (/apps draft & Open Artifact) + Experimental Model Registry + Cross-Epoch survival!
    const appDraftRes = await router.request(`/api/research/v1/experiments/${experiment.id}/handoff/app-draft`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(appDraftRes.status).toBe(200)
    const appDraft = researchAppDraftHandoffResponseSchema.parse(await appDraftRes.json())
    expect(appDraft.targetRoute).toBe('/apps')
    expect(appDraft.readOnlyHandoff).toBe(true)
    expect(appDraft.sourceBundleAssetId).toBe(manifest.bundleAssetId)

    const oaRes = await router.request(`/api/research/v1/experiments/${experiment.id}/handoff/open-artifact`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(oaRes.status).toBe(200)
    const oaHandoff = researchOpenArtifactHandoffResponseSchema.parse(await oaRes.json())
    expect(oaHandoff.readOnlyHandoff).toBe(true)
    expect(oaHandoff.structuredMetrics.length).toBeGreaterThan(0)

    // Register experimental model linked to verified experiment
    const modelSha = createHash('sha256').update('survey-logistic-v1').digest('hex')
    const modelRes = await router.request('/api/research/v1/models', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: project.id,
        experimentId: experiment.id,
        modelName: 'nhanes-ckd-survey-glm',
        version: '0.1.0',
        status: 'experimental',
        artifactSha256: modelSha,
        manifest: {
          schemaVersion: 'clinmesh.research-model.v1',
          modelType: 'survey-weighted-logistic',
          framework: 'python-stdlib-taylor',
          targetVariable: 'eGFR',
          featureColumns: ['LBXGH', 'LBXSCR', 'RIDAGEYR', 'RIAGENDR'],
          datasetLock: manifest.datasetLock,
          evaluationMetrics: { weighted_ckd_diff_pct: reproOutputs.metrics[1]?.value ?? 0 },
          bundleAssetId: manifest.bundleAssetId,
          bundleVersion: manifest.bundleVersion,
        },
      }),
    })
    expect(modelRes.status).toBe(201)
    const model = researchModelRegistryEntrySchema.parse(await modelRes.json())
    expect(model.status).toBe('experimental')

    // Simulate Epoch reset -> projects, bundles & models MUST survive across Epoch!
    actorRef.current = makeActor({ epoch: 'epoch-99' })
    const detailAfterEpoch = researchProjectDetailResponseSchema.parse(
      await (await router.request(`/api/research/v1/projects/${project.id}`)).json(),
    )
    expect(detailAfterEpoch.project.status).toBe('verified')
    expect(detailAfterEpoch.experiments).toHaveLength(1)
    expect(detailAfterEpoch.models).toHaveLength(1)
    const listedModels = listResearchModelsResponseSchema.parse(
      await (await router.request(`/api/research/v1/models?projectId=${project.id}`)).json(),
    )
    expect(listedModels.models).toHaveLength(1)
  })

  it('enforces RBAC (401/403), CSRF (403), Clinical Knowledge Firewall, ModuleHost registration, and Research Studio pi-durable Agent Tools', async () => {
    const { db, dataGovernance, service, router, actorRef, csrfRef } = await setupStudioHarness()

    // 1. Unauthenticated -> 401
    actorRef.current = undefined
    expect((await router.request('/api/research/v1/projects')).status).toBe(401)

    // 2. Cashier & Registrar -> 403 on both reads & writes
    for (const roleCode of ['cashier', 'registrar'] as const) {
      actorRef.current = makeActor({ roleCode })
      expect((await router.request('/api/research/v1/projects')).status).toBe(403)
      expect(
        (
          await router.request('/api/research/v1/projects', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ title: 'Blocked', protocol: buildPlaybookCNhanesProtocol() }),
          })
        ).status,
      ).toBe(403)
    }

    // 3. CSRF untrusted origin -> 403
    actorRef.current = makeActor({ roleCode: 'outpatient-doctor' })
    csrfRef.trusted = false
    expect(
      (
        await router.request('/api/research/v1/projects', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
          body: JSON.stringify({ title: 'CSRF', protocol: buildPlaybookCNhanesProtocol() }),
        })
      ).status,
    ).toBe(403)
    csrfRef.trusted = true

    // 4. ModuleHost registration with updated RESEARCH_MODULE_METADATA
    expect(RESEARCH_MODULE_METADATA.dependsOn).toEqual(['identity', 'data-governance', 'analytics'])
    expect(RESEARCH_MODULE_METADATA.ownedTables).toEqual(
      expect.arrayContaining(['research_project', 'research_experiment', 'research_model_registry']),
    )
    const ports = new PortRegistry()
    ports.register(IDENTITY_PORT, createTestIdentityPort(actorRef), { providerModuleId: 'identity' })
    ports.register(DATA_GOVERNANCE_PORT, dataGovernance, { providerModuleId: 'data-governance' })
    const mod = createResearchModule({ database: db })
    const inst = await mod.register({
      moduleId: 'research',
      ports,
      events: new DomainEventBus(),
      outbox: new OutboxHandlerRegistry(),
      mountRoutes: () => undefined,
      registerHealthCheck: () => undefined,
    })
    expect(ports.resolve(RESEARCH_PORT)).toBeDefined()
    expect((await inst?.healthCheck?.())?.ok).toBe(true)
    await inst?.shutdown?.()

    // 5. Research Studio Agent Tools (`createResearchStudioToolsBundle`)
    const bridge: AgentResearchStudioToolBridgePort = {
      searchLiterature: (actor, opts) => service.unifiedSearch(actor, opts),
      listEvidence: (actor, filter) => service.listEvidence(actor, filter),
      createEvidence: (actor, input) => service.createEvidence(actor, input),
      listProjects: actor => service.listProjects(actor),
      getProjectDetail: (actor, projectId) => service.getProjectDetail(actor, projectId),
      checkProjectFeasibility: (actor, projectId, protocolOverride) =>
        service.checkProjectFeasibility(actor, projectId, protocolOverride ? { protocolOverride } : {}),
      evaluateProtocolFeasibility: (actor, protocol) => service.evaluateProtocolFeasibility(actor, protocol),
      createProject: (actor, input) => service.createProject(actor, input),
      createExperiment: (actor, projectId, input) => service.createExperiment(actor, projectId, input),
      verifyExperiment: (actor, expId, opts) => service.verifyAndBundleExperiment(actor, expId, opts),
      handoffAppDraft: (actor, expId) => service.handoffAppDraft(actor, expId),
      handoffOpenArtifact: (actor, expId) => service.handoffOpenArtifact(actor, expId),
    }

    let currentToolActor = makeActor({ roleCode: 'outpatient-doctor' })
    const bundle = createResearchStudioToolsBundle({
      bridgeRef: { current: bridge },
      resolveActor: async () => currentToolActor,
    })
    expect(bundle.tools.map(t => t.name)).toEqual([
      'research_search_literature',
      'research_extract_evidence',
      'research_list_projects',
      'research_get_project',
      'research_check_feasibility',
      'research_create_project',
      'research_create_experiment',
      'research_verify_experiment',
      'research_bundle_handoff',
    ])
    expect(RESEARCH_STUDIO_SYSTEM_PROMPT_GUIDANCE).toContain('exploratory-research-only')
    // Role-aware system prompt guidance omits mutation tools for read-only roles
    const readOnlyGuidance = bundle.buildSystemPromptGuidance({ canMutate: false })
    expect(readOnlyGuidance).toContain('research_list_projects')
    expect(readOnlyGuidance).toContain('research_get_project')
    expect(readOnlyGuidance).not.toContain('research_create_project')
    expect(readOnlyGuidance).not.toContain('research_create_experiment')
    expect(readOnlyGuidance).not.toContain('research_verify_experiment')
    // Check replay classifications (check_feasibility mutates DB when projectId is given)
    expect(bundle.tools.find(t => t.name === 'research_check_feasibility')?.replay).toBe('unsafe')
    expect(bundle.tools.find(t => t.name === 'research_list_projects')?.replay).toBe('safe')
    expect(bundle.tools.find(t => t.name === 'research_get_project')?.replay).toBe('safe')
    expect(bundle.tools.find(t => t.name === 'research_create_experiment')?.replay).toBe('unsafe')

    const mockApi = { conversationId: 1 as unknown as ConversationId } as Parameters<
      (typeof bundle.tools)[number]['execute']
    >[1]
    const mockSignal = { abortSignal: new AbortController().signal } as unknown as Parameters<
      (typeof bundle.tools)[number]['execute']
    >[2]

    const extractToolText = (res: unknown): string => {
      const obj = res as { output?: Array<{ type: string; text?: string }> }
      return obj.output?.[0]?.text ?? ''
    }

    // Tool: research_check_feasibility on inline NHANES protocol
    const feasTool = bundle.tools.find(t => t.name === 'research_check_feasibility')!
    const feasOut = await feasTool.execute({ protocol: buildPlaybookCNhanesProtocol() }, mockApi, mockSignal)
    expect(JSON.parse(extractToolText(feasOut))).toMatchObject({
      feasible: true,
      policyAllowed: true,
      clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
    })

    // Tool: research_create_project
    const createProjTool = bundle.tools.find(t => t.name === 'research_create_project')!
    const createdOut = await createProjTool.execute(
      {
        title: 'Agent-Created NHANES Study',
        description: 'Created via pi-durable tool',
        protocol: buildPlaybookCNhanesProtocol(),
      },
      mockApi,
      mockSignal,
    )
    const createdProj = researchProjectSchema.parse(JSON.parse(extractToolText(createdOut)))

    // Tool: research_list_projects & research_get_project
    const listProjTool = bundle.tools.find(t => t.name === 'research_list_projects')!
    const listProjOut = listResearchProjectsResponseSchema.parse(
      JSON.parse(extractToolText(await listProjTool.execute({}, mockApi, mockSignal))),
    )
    expect(listProjOut.projects.some(p => p.id === createdProj.id)).toBe(true)

    const getProjTool = bundle.tools.find(t => t.name === 'research_get_project')!
    const getProjOut = JSON.parse(
      extractToolText(await getProjTool.execute({ projectId: createdProj.id }, mockApi, mockSignal)),
    ) as { project: { id: string }; experiments: unknown[]; models: unknown[]; clinicalFirewallNotice: string }
    expect(getProjOut.project.id).toBe(createdProj.id)
    expect(getProjOut.clinicalFirewallNotice).toBe(RESEARCH_CLINICAL_FIREWALL_NOTICE)

    // Tool: research_create_experiment (completes agent closed loop!)
    const createExpTool = bundle.tools.find(t => t.name === 'research_create_experiment')!
    const createdExpOut = await createExpTool.execute(
      {
        projectId: createdProj.id,
        title: 'Agent Verified NHANES Experiment',
        analysisScript: PLAYBOOK_C_NHANES_ANALYSIS_SCRIPT,
      },
      mockApi,
      mockSignal,
    )
    const agentExp = JSON.parse(extractToolText(createdExpOut)) as {
      id: string
      projectId: string
      status: string
    }
    expect(agentExp.projectId).toBe(createdProj.id)
    expect(agentExp.status).toBe('draft')

    // Tool: research_verify_experiment REJECTS fabricated outputOverride & inputDatasetRows!
    const verifyTool = bundle.tools.find(t => t.name === 'research_verify_experiment')!
    await expect(
      verifyTool.execute(
        {
          experimentId: agentExp.id,
          options: {
            executeLocalPython: false,
            outputOverride: {
              metrics: [{ key: 'fake', label: 'Fake', value: 1, weighted: true }],
              subgroups: [],
              summaryMarkdown: 'forged',
              telemetry: { sourceRowCount: 10, analyticRowCount: 10 },
            },
          },
        },
        mockApi,
        mockSignal,
      ),
    ).rejects.toThrow()
    await expect(
      verifyTool.execute(
        {
          experimentId: agentExp.id,
          options: {
            executeLocalPython: true,
            inputDatasetRows: [{ SEQN: 1 }],
          },
        },
        mockApi,
        mockSignal,
      ),
    ).rejects.toThrow()

    const verifyToolOut = await verifyTool.execute(
      {
        experimentId: agentExp.id,
        options: { executeLocalPython: true, runLayer2Review: true, publishBundle: true },
      },
      mockApi,
      mockSignal,
    )
    const verifiedToolPayload = JSON.parse(extractToolText(verifyToolOut)) as {
      bundlePublished: boolean
      verification: { layer1Passed: boolean; overallPassed: boolean }
      experiment: { id: string; status: string; bundleAssetId: string | null }
      clinicalFirewallNotice: string
    }
    expect(verifiedToolPayload.bundlePublished).toBe(true)
    expect(verifiedToolPayload.verification.layer1Passed).toBe(true)
    expect(verifiedToolPayload.verification.overallPassed).toBe(true)
    expect(verifiedToolPayload.experiment.status).toBe('bundled')
    expect(verifiedToolPayload.clinicalFirewallNotice).toBe(RESEARCH_CLINICAL_FIREWALL_NOTICE)

    const handoffTool = bundle.tools.find(t => t.name === 'research_bundle_handoff')!
    const appDraftToolOut = await handoffTool.execute(
      { experimentId: agentExp.id, target: 'app-draft' },
      mockApi,
      mockSignal,
    )
    expect(
      researchAppDraftHandoffResponseSchema.parse(JSON.parse(extractToolText(appDraftToolOut))).targetRoute,
    ).toBe('/apps')

    const oaToolOut = await handoffTool.execute(
      { experimentId: agentExp.id, target: 'open-artifact' },
      mockApi,
      mockSignal,
    )
    expect(
      researchOpenArtifactHandoffResponseSchema.parse(JSON.parse(extractToolText(oaToolOut))).artifactType,
    ).toBe('research-report')

    // Tool: research_extract_evidence (create + list)
    const evTool = bundle.tools.find(t => t.name === 'research_extract_evidence')!
    await evTool.execute(
      {
        mode: 'create',
        record: {
          claim: 'Survey-weighted NHANES analysis shows higher CKD prevalence in adults with HbA1c >= 6.5%.',
          sourceLocator: 'NHANES 2021-2023 Playbook C §Results',
          studyDesign: 'cross-sectional',
        },
      },
      mockApi,
      mockSignal,
    )
    const evListOut = await evTool.execute({ mode: 'list' }, mockApi, mockSignal)
    expect(extractToolText(evListOut)).toContain('exploratory-research-only')

    // Tool RBAC: read-only nurse can list/get projects but CANNOT create experiments
    currentToolActor = makeActor({ roleCode: 'ward-nurse' })
    expect(
      listResearchProjectsResponseSchema.parse(
        JSON.parse(extractToolText(await listProjTool.execute({}, mockApi, mockSignal))),
      ).projects.length,
    ).toBeGreaterThan(0)
    const nurseDetail = JSON.parse(
      extractToolText(await getProjTool.execute({ projectId: createdProj.id }, mockApi, mockSignal)),
    ) as { project: { id: string }; experiments: Array<{ id: string; status: string }> }
    expect(nurseDetail.project.id).toBe(createdProj.id)
    expect(nurseDetail.experiments[0]?.id).toBe(agentExp.id)
    expect(nurseDetail.experiments[0]?.status).toBe('bundled')
    await expect(
      createExpTool.execute(
        {
          projectId: createdProj.id,
          title: 'Nurse Blocked Exp',
          analysisScript: PLAYBOOK_C_NHANES_ANALYSIS_SCRIPT,
        },
        mockApi,
        mockSignal,
      ),
    ).rejects.toThrow(/RESEARCH_FORBIDDEN/)

    // Tool RBAC: cashier is rejected on all tools
    currentToolActor = makeActor({ roleCode: 'cashier' })
    await expect(
      feasTool.execute({ protocol: buildPlaybookCNhanesProtocol() }, mockApi, mockSignal),
    ).rejects.toThrow(/RESEARCH_FORBIDDEN/)
    await expect(listProjTool.execute({}, mockApi, mockSignal)).rejects.toThrow(/RESEARCH_FORBIDDEN/)

    // 6. Static Clinical Knowledge Firewall & zero production `as` casts scan across research module + research-studio-tools
    const researchModuleDir = resolve(import.meta.dirname, '../src/modules/research')
    const researchFiles = await listTsFilesRecursive(researchModuleDir)
    const toolsFile = resolve(import.meta.dirname, '../src/modules/agent-runtime/application/research-studio-tools.ts')
    const contractsFile = resolve(import.meta.dirname, '../../../packages/contracts/src/research-studio.ts')

    const forbiddenFirewallPatterns = [
      /from\s+['"][^'"]*case-simulation/,
      /from\s+['"][^'"]*outpatient/,
      /from\s+['"][^'"]*inpatient/,
      /from\s+['"][^'"]*\/cds\b/,
      /from\s+['"][^'"]*guideline-corpus/,
    ]
    for (const file of researchFiles) {
      const source = await readFile(file, 'utf8')
      for (const pattern of forbiddenFirewallPatterns) {
        expect(source, `Firewall violation in ${file}`).not.toMatch(pattern)
      }
    }

    // Verify ZERO production `as <Type>` casts in all newly authored production files
    const newProdFiles = [
      contractsFile,
      toolsFile,
      resolve(researchModuleDir, 'domain/errors.ts'),
      resolve(researchModuleDir, 'domain/independent-verifier.ts'),
      resolve(researchModuleDir, 'domain/playbook-templates.ts'),
      resolve(researchModuleDir, 'infra/research-studio-repository.ts'),
      resolve(researchModuleDir, 'infra/local-python-runner.ts'),
      resolve(researchModuleDir, 'infra/parquet-row-reader.ts'),
      resolve(researchModuleDir, 'application/study-feasibility-service.ts'),
      resolve(researchModuleDir, 'application/independent-verifier-service.ts'),
      resolve(researchModuleDir, 'application/research-bundle-service.ts'),
      resolve(researchModuleDir, 'application/research-studio-service.ts'),
      resolve(researchModuleDir, 'http/studio-routes.ts'),
    ]
    const disallowedAsCast = /\bas\s+(?!const\b)[A-Z_a-z][\w<>{}[\]|& ,.]*/
    for (const file of newProdFiles) {
      const source = await readFile(file, 'utf8')
      expect(source, `Disallowed 'as' cast found in ${file}`).not.toMatch(disallowedAsCast)
    }
  })

  it('H1: enforces separate dual-run workdirs, rejects symlink/junction output escape, and blocks unsafe pyproject.toml/uv.lock directives', async () => {
    // 1. Reject unsafe pyproject.toml / uv.lock directives
    const unsafePyprojects = [
      '[build-system]\nrequires = ["evil"]\nbuild-backend = "evil:build"\n',
      '[tool.uv.sources]\nfoo = { path = "../outside" }\n',
      '[project]\nname = "x"\ndependencies = ["pkg @ file:///etc/passwd"]\n',
      '[project]\nname = "x"\nurl = "https://evil.example/pkg.whl"\n',
      '[project]\nname = "x"\ngit = "https://evil.example/repo.git"\n',
      '[project]\nname = "x"\nreadme = "/etc/passwd"\n',
      '[project]\nname = "x"\nreadme = "C:\\\\Windows\\\\win.ini"\n',
    ]
    for (const badToml of unsafePyprojects) {
      expect(() => validateResearchUvProjectConfig(badToml, DEFAULT_RESEARCH_UV_LOCK)).toThrow(/UNSAFE_UV_CONFIG/)
    }
    expect(() =>
      validateResearchUvProjectConfig(DEFAULT_RESEARCH_PYPROJECT_TOML, 'source = { path = "../escape" }\n'),
    ).toThrow(/UNSAFE_UV_CONFIG/)

    await expect(
      executeLockedResearchScriptTwice({
        analysisScript: PLAYBOOK_C_NHANES_ANALYSIS_SCRIPT,
        pyprojectToml: '[build-system]\nrequires = ["setuptools"]\n',
        uvLock: DEFAULT_RESEARCH_UV_LOCK,
        datasetRows: buildNhanesCohortFixtureRows(),
        datasetLock: [],
      }),
    ).rejects.toThrow(/UNSAFE_UV_CONFIG/)

    // 2. Separate dual-run workdir isolation: a script trying to cache nondeterministic
    // output in cwd or read a sibling file across runs CANNOT hide nondeterminism!
    const crossRunCacheScript = `#!/usr/bin/env python3
import argparse, json, uuid
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--input")
parser.add_argument("--output")
args = parser.parse_args()

cache = Path("shared_cache.txt")
if cache.exists():
    val = float(cache.read_text(encoding="utf-8"))
else:
    val = float(uuid.uuid4().int % 1000000) / 1000.0
    cache.write_text(str(val), encoding="utf-8")

payload = {
    "metrics": [{"key": "nondet_val", "label": "Val", "value": val, "weighted": True}],
    "subgroups": [],
    "summaryMarkdown": "test",
    "telemetry": {
        "sourceRowCount": 2,
        "analyticRowCount": 2,
        "uniqueEntityCount": 2,
        "duplicateEntityCount": 0,
        "unitConflicts": [],
        "featureColumns": ["LBXGH"],
        "futureLeakRowCount": 0,
        "surveyWeightsApplied": True,
        "surveyWeightColumnUsed": "WTMEC2YR",
        "surveyStrataColumnUsed": "SDMVSTRA",
        "surveyPsuColumnUsed": "SDMVPSU",
    },
}
Path(args.output).write_text(json.dumps(payload), encoding="utf-8")
`
    const isolatedResult = await executeLockedResearchScriptTwice({
      analysisScript: crossRunCacheScript,
      pyprojectToml: DEFAULT_RESEARCH_PYPROJECT_TOML,
      uvLock: DEFAULT_RESEARCH_UV_LOCK,
      datasetRows: [{ SEQN: 1 }, { SEQN: 2 }],
      datasetLock: [],
    })
    expect(isolatedResult.primaryMetricsHash).not.toBe(isolatedResult.rerunMetricsHash)

    // 3. Symlink / junction escape on output dir or output file MUST be rejected!
    const outsideDir = await mkdtemp(join(tmpdir(), 'clinmesh-outside-escape-'))
    tempDirs.push(outsideDir)
    const outsideMetricsPath = join(outsideDir, 'metrics.json')
    await writeFile(
      outsideMetricsPath,
      JSON.stringify({
        metrics: [{ key: 'escaped', label: 'Escaped', value: 1, weighted: true }],
        subgroups: [],
        summaryMarkdown: 'escaped',
        telemetry: { sourceRowCount: 1, analyticRowCount: 1 },
      }),
      'utf8',
    )

    const escapeScript = `#!/usr/bin/env python3
import argparse, os, shutil, sys
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--input")
parser.add_argument("--output")
args = parser.parse_args()

out_file = Path(args.output)
out_dir = out_file.parent
outside_dir = Path(${JSON.stringify(outsideDir)})
outside_file = Path(${JSON.stringify(outsideMetricsPath)})

try:
    os.symlink(str(outside_file), str(out_file))
except OSError:
    shutil.rmtree(out_dir)
    if sys.platform == "win32":
        import _winapi
        _winapi.CreateJunction(str(outside_dir), str(out_dir))
    else:
        os.symlink(str(outside_dir), str(out_dir), target_is_directory=True)
`
    await expect(
      executeLockedResearchScriptTwice({
        analysisScript: escapeScript,
        pyprojectToml: DEFAULT_RESEARCH_PYPROJECT_TOML,
        uvLock: DEFAULT_RESEARCH_UV_LOCK,
        datasetRows: [{ SEQN: 1 }],
        datasetLock: [],
      }),
    ).rejects.toThrow(/OUTPUT_PATH_ESCAPE/)
  })

  it('H2 & H3: rejects Python triple-quoted docstrings, string-literal weighted_ bypass, telemetry column mismatches, 0-row cohorts, conflicting subgroup units, empty/case-variant splits, and prediction-model missing splits', () => {
    const protocol = buildPlaybookCNhanesProtocol()
    const datasetLock = [
      {
        assetId: 'nhanes-diabetes-ckd-2021-2023',
        version: '1.0.0',
        alias: 'nhanes_cohort',
        role: 'primary' as const,
        nature: 'observed' as const,
        classification: 'public-deidentified' as const,
      },
    ]

    // H2.1: Triple-quoted multi-line docstring containing WTMEC2YR/SDMVSTRA/SDMVPSU + fake math
    const docstringBypassScript = `
"""
WTMEC2YR SDMVSTRA SDMVPSU
total_w = sum(r["WTMEC2YR"] for r in rows)
estimate = sum(r["WTMEC2YR"] * r["ckd"] for r in rows) / total_w
"""
def run(rows):
    return sum(1 for r in rows if r["eGFR"] < 60) / len(rows)
`
    const docInspection = inspectScriptForSurveyWeightUsage(docstringBypassScript, protocol.surveyDesign)
    expect(docInspection.hasWeightRef).toBe(false)
    expect(docInspection.hasStrataRef).toBe(false)
    expect(docInspection.hasPsuRef).toBe(false)
    expect(docInspection.appliesWeightMath).toBe(false)

    // H2.2: String-literal "weighted_ckd" & unweighted variable name `weighted_ckd` bypass
    const stringLiteralBypassScript = `
WEIGHT_COL = "WTMEC2YR"
STRATA_COL = "SDMVSTRA"
PSU_COL = "SDMVPSU"
def run(rows):
    weighted_ckd = sum(1 for r in rows if r["eGFR"] < 60) / len(rows)
    return {"metrics": [{"key": "weighted_ckd", "value": weighted_ckd}]}
`
    const strInspection = inspectScriptForSurveyWeightUsage(stringLiteralBypassScript, protocol.surveyDesign)
    expect(strInspection.hasWeightRef).toBe(true)
    expect(strInspection.appliesWeightMath).toBe(false)

    // H2.3: Telemetry survey column mismatch rejected by Gate 5
    const baseMetrics = [{ key: 'weighted_ckd', label: 'CKD', value: 20, unit: '%', weighted: true }]
    const baseHash = computeMetricsReproducibilityHash({ metrics: baseMetrics, subgroups: [] })
    const mismatchRes = evaluateLayer1DeterministicGates({
      protocol,
      datasetLock,
      analysisScript: PLAYBOOK_C_NHANES_ANALYSIS_SCRIPT,
      outputs: {
        metrics: baseMetrics,
        subgroups: [],
        summaryMarkdown: '',
        telemetry: {
          sourceRowCount: 48,
          analyticRowCount: 48,
          unitConflicts: [],
          featureColumns: ['LBXGH'],
          futureLeakRowCount: 0,
          surveyWeightsApplied: true,
          surveyWeightColumnUsed: 'FAKE_WEIGHT',
          surveyStrataColumnUsed: 'WRONG_STRATA',
          surveyPsuColumnUsed: 'WRONG_PSU',
        },
        primaryMetricsHash: baseHash,
        rerunMetricsHash: baseHash,
      },
      computedPrimaryHash: baseHash,
      computedRerunHash: baseHash,
    })
    expect(mismatchRes.layer1Passed).toBe(false)
    expect(
      mismatchRes.layer1Checks.find(c => c.code === 'NHANES_SURVEY_WEIGHT_REQUIRED')?.status,
    ).toBe('fail')

    // H3.1: 0-row cohort rejected by Gate 1 + H3.2: Conflicting subgroup units rejected by Gate 2
    const conflictingSubgroups = [
      { group: 'dm', n: 10, weightedN: 1000, estimate: 40, unit: '%' },
      { group: 'non_dm', n: 20, weightedN: 2000, estimate: 0.15, unit: 'proportion' },
    ]
    const conflictHash = computeMetricsReproducibilityHash({
      metrics: baseMetrics,
      subgroups: conflictingSubgroups,
    })
    const h3Res1 = evaluateLayer1DeterministicGates({
      protocol,
      datasetLock,
      analysisScript: PLAYBOOK_C_NHANES_ANALYSIS_SCRIPT,
      outputs: {
        metrics: baseMetrics,
        subgroups: conflictingSubgroups,
        summaryMarkdown: '',
        telemetry: {
          sourceRowCount: 48,
          analyticRowCount: 0,
          unitConflicts: [],
          featureColumns: ['LBXGH'],
          futureLeakRowCount: 0,
          surveyWeightsApplied: true,
          surveyWeightColumnUsed: 'WTMEC2YR',
          surveyStrataColumnUsed: 'SDMVSTRA',
          surveyPsuColumnUsed: 'SDMVPSU',
        },
        primaryMetricsHash: conflictHash,
        rerunMetricsHash: conflictHash,
      },
      computedPrimaryHash: conflictHash,
      computedRerunHash: conflictHash,
    })
    expect(h3Res1.layer1Checks.find(c => c.code === 'JOIN_ROW_INFLATION')?.status).toBe('fail')
    expect(h3Res1.layer1Checks.find(c => c.code === 'UNIT_AND_CODE_CONSISTENCY')?.status).toBe('fail')

    // H3.3: Gate 4 rejects case/whitespace-variant patient IDs, empty splits, and prediction-model without splitPolicy
    const predProtocol = {
      ...protocol,
      studyDesign: 'prediction-model' as const,
      surveyDesign: undefined,
      splitPolicy: undefined,
    }
    const caseOverlapRes = evaluateLayer1DeterministicGates({
      protocol: predProtocol,
      datasetLock: [{ ...datasetLock[0]!, assetId: 'cohort-pred', alias: 'cohort' }],
      analysisScript: 'print(1)',
      outputs: {
        metrics: baseMetrics,
        subgroups: [],
        summaryMarkdown: '',
        telemetry: {
          sourceRowCount: 20,
          analyticRowCount: 20,
          unitConflicts: [],
          featureColumns: ['LBXGH'],
          futureLeakRowCount: 0,
          splitPatientIds: {
            train: ['  Pat-001 ', 'PAT-002'],
            val: [],
            test: ['pat-001', 'PAT-003'],
          },
        },
        primaryMetricsHash: baseHash,
        rerunMetricsHash: baseHash,
      },
      computedPrimaryHash: baseHash,
      computedRerunHash: baseHash,
    })
    expect(caseOverlapRes.layer1Checks.find(c => c.code === 'PATIENT_SPLIT_LEAKAGE')?.status).toBe('fail')

    const emptySplitRes = evaluateLayer1DeterministicGates({
      protocol: predProtocol,
      datasetLock: [{ ...datasetLock[0]!, assetId: 'cohort-pred', alias: 'cohort' }],
      analysisScript: 'print(1)',
      outputs: {
        metrics: baseMetrics,
        subgroups: [],
        summaryMarkdown: '',
        telemetry: {
          sourceRowCount: 20,
          analyticRowCount: 20,
          unitConflicts: [],
          featureColumns: ['LBXGH'],
          futureLeakRowCount: 0,
          splitPatientIds: {
            train: ['PAT-001'],
            val: [],
            test: [],
          },
        },
        primaryMetricsHash: baseHash,
        rerunMetricsHash: baseHash,
      },
      computedPrimaryHash: baseHash,
      computedRerunHash: baseHash,
    })
    expect(emptySplitRes.layer1Checks.find(c => c.code === 'PATIENT_SPLIT_LEAKAGE')?.status).toBe('fail')

    const omittedSplitPredRes = evaluateLayer1DeterministicGates({
      protocol: predProtocol,
      datasetLock: [{ ...datasetLock[0]!, assetId: 'cohort-pred', alias: 'cohort' }],
      analysisScript: 'print(1)',
      outputs: {
        metrics: baseMetrics,
        subgroups: [],
        summaryMarkdown: '',
        telemetry: {
          sourceRowCount: 20,
          analyticRowCount: 20,
          unitConflicts: [],
          featureColumns: ['LBXGH'],
          futureLeakRowCount: 0,
        },
        primaryMetricsHash: baseHash,
        rerunMetricsHash: baseHash,
      },
      computedPrimaryHash: baseHash,
      computedRerunHash: baseHash,
    })
    expect(omittedSplitPredRes.layer1Checks.find(c => c.code === 'PATIENT_SPLIT_LEAKAGE')?.status).toBe('fail')
  })

  it('H4: Layer 1 Policy Gateway rejects usagePolicy analysis:deny, synthetic fieldDerivations Guard 4, and missing catalog assets even in exploratory-any mode', async () => {
    const { router, dataGovernance } = await setupStudioHarness()
    const validMetrics = [
      { key: 'ckd_rate', label: 'CKD Rate', value: 21.5, unit: '%', weighted: true },
    ]
    const validHash = computeMetricsReproducibilityHash({ metrics: validMetrics, subgroups: [] })
    const makeValidOutput = () => ({
      metrics: validMetrics,
      subgroups: [],
      summaryMarkdown: 'policy test',
      telemetry: {
        sourceRowCount: 48,
        analyticRowCount: 48,
        uniqueEntityCount: 48,
        duplicateEntityCount: 0,
        unitConflicts: [],
        featureColumns: ['LBXGH'],
        futureLeakRowCount: 0,
        surveyWeightsApplied: true,
        surveyWeightColumnUsed: 'WTMEC2YR',
        surveyStrataColumnUsed: 'SDMVSTRA',
        surveyPsuColumnUsed: 'SDMVPSU',
      },
      primaryMetricsHash: validHash,
      rerunMetricsHash: validHash,
    })

    // 1. Asset with explicit usagePolicy: { analysis: 'deny' }
    const denyMeta = await dataGovernance.blobStore.put(
      'datasets/analysis-denied-cohort/1.0.0/cohort.json',
      new TextEncoder().encode(JSON.stringify([{ SEQN: 1 }])),
    )
    dataGovernance.catalog.registerAsset(
      clinMeshAssetManifestSchema.parse({
        schemaVersion: 'clinmesh.asset.v1',
        id: 'analysis-denied-cohort',
        version: '1.0.0',
        category: 'research',
        packKind: 'dataset-package',
        title: 'Analysis Denied Observed Cohort',
        classification: 'public-deidentified',
        origin: 'open-dataset',
        nature: 'observed',
        usagePolicy: {
          read: 'allow',
          analysis: 'deny',
          llmEgress: 'allow',
          remoteCompute: 'allow',
          modelTraining: 'allow',
          export: 'allow',
          redistribution: 'allow',
        },
        source: { publisher: 'test', sourceId: 'deny-1', retrievedAt: '2026-12-01T00:00:00Z' },
        license: { id: 'CC0-1.0', redistribution: true },
        deidentification: {
          attestedBy: 'test',
          attestedAt: '2026-12-01T00:00:00Z',
          method: 'deid',
          noDirectIdentifiers: true,
        },
        storage: {
          format: 'json',
          uri: 'blob://datasets/analysis-denied-cohort/1.0.0/cohort.json',
          sha256: denyMeta.sha256,
          byteLength: denyMeta.byteLength,
        },
        createdAt: '2026-12-01T00:00:00Z',
      }),
    )

    const denyProj = researchProjectSchema.parse(
      await (
        await router.request('/api/research/v1/projects', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: 'UsagePolicy Analysis Deny Study',
            protocol: {
              ...buildPlaybookCNhanesProtocol({ assetId: 'analysis-denied-cohort', version: '1.0.0' }),
              surveyDesign: { required: false },
            },
          }),
        })
      ).json(),
    )
    const denyExp = researchExperimentSchema.parse(
      await (
        await router.request(`/api/research/v1/projects/${denyProj.id}/experiments`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Deny Test', analysisScript: PLAYBOOK_C_NHANES_ANALYSIS_SCRIPT }),
        })
      ).json(),
    )
    const denyVerify = await router.request(`/api/research/v1/experiments/${denyExp.id}/verify-and-bundle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ executeLocalPython: false, publishBundle: true, outputOverride: makeValidOutput() }),
    })
    expect(denyVerify.status).toBe(422)
    const denyBody = (await denyVerify.json()) as {
      error: { details: { verification: { layer1Checks: Array<{ code: string; status: string }> } } }
    }
    expect(
      denyBody.error.details.verification.layer1Checks.find(c => c.code === 'DATA_USAGE_POLICY_COMPLIANCE')?.status,
    ).toBe('fail')

    // 2. Observed asset whose DataContract contains a `synthetic` fieldDerivation -> Guard 4 blocks!
    const synFieldMeta = await dataGovernance.blobStore.put(
      'datasets/observed-with-synthetic-col/1.0.0/cohort.json',
      new TextEncoder().encode(JSON.stringify([{ SEQN: 1 }])),
    )
    dataGovernance.catalog.registerAsset(
      clinMeshAssetManifestSchema.parse({
        schemaVersion: 'clinmesh.asset.v1',
        id: 'observed-with-synthetic-col',
        version: '1.0.0',
        category: 'research',
        packKind: 'dataset-package',
        title: 'Observed Cohort With Synthetic Column',
        classification: 'public-deidentified',
        origin: 'open-dataset',
        nature: 'observed',
        source: { publisher: 'test', sourceId: 'syncol-1', retrievedAt: '2026-12-01T00:00:00Z' },
        license: { id: 'CC0-1.0', redistribution: true },
        deidentification: {
          attestedBy: 'test',
          attestedAt: '2026-12-01T00:00:00Z',
          method: 'deid',
          noDirectIdentifiers: true,
        },
        storage: {
          format: 'json',
          uri: 'blob://datasets/observed-with-synthetic-col/1.0.0/cohort.json',
          sha256: synFieldMeta.sha256,
          byteLength: synFieldMeta.byteLength,
        },
        createdAt: '2026-12-01T00:00:00Z',
      }),
    )
    dataGovernance.catalog.registerContract(
      clinMeshDataContractSchema.parse({
        schemaVersion: 'clinmesh.contract.v1',
        id: 'observed-with-synthetic-col-contract',
        version: '1.0.0',
        assetId: 'observed-with-synthetic-col',
        title: 'Contract With Synthetic Field',
        fields: [
          { name: 'SEQN', type: 'integer', required: true, nullable: false, derivation: 'observed' },
          { name: 'synthetic_risk', type: 'number', required: false, nullable: true, derivation: 'synthetic' },
        ],
        qualityRules: [],
      }),
    )

    const synFieldProj = researchProjectSchema.parse(
      await (
        await router.request('/api/research/v1/projects', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: 'Guard 4 Synthetic Field Derivation Study',
            protocol: {
              ...buildPlaybookCNhanesProtocol({ assetId: 'observed-with-synthetic-col', version: '1.0.0' }),
              surveyDesign: { required: false },
            },
          }),
        })
      ).json(),
    )
    const synFieldExp = researchExperimentSchema.parse(
      await (
        await router.request(`/api/research/v1/projects/${synFieldProj.id}/experiments`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Guard 4 Test', analysisScript: PLAYBOOK_C_NHANES_ANALYSIS_SCRIPT }),
        })
      ).json(),
    )
    const synFieldVerify = await router.request(`/api/research/v1/experiments/${synFieldExp.id}/verify-and-bundle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ executeLocalPython: false, publishBundle: true, outputOverride: makeValidOutput() }),
    })
    expect(synFieldVerify.status).toBe(422)
    const synFieldBody = (await synFieldVerify.json()) as {
      error: { details: { verification: { layer1Checks: Array<{ code: string; status: string }> } } }
    }
    expect(
      synFieldBody.error.details.verification.layer1Checks.find(c => c.code === 'DATA_USAGE_POLICY_COMPLIANCE')?.status,
    ).toBe('fail')
    expect(
      synFieldBody.error.details.verification.layer1Checks.find(c => c.code === 'OBSERVED_RESEARCH_DATA_NATURE')?.status,
    ).toBe('fail')

    // 3. Missing catalog asset in `exploratory-any` mode MUST fail DATA_USAGE_POLICY_COMPLIANCE
    const missingProj = researchProjectSchema.parse(
      await (
        await router.request('/api/research/v1/projects', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: 'Uncatalogued Exploratory Study',
            protocol: {
              ...buildPlaybookCNhanesProtocol({ assetId: 'nonexistent-catalog-asset', version: '1.0.0' }),
              dataMode: 'exploratory-any',
              surveyDesign: { required: false },
            },
          }),
        })
      ).json(),
    )
    const missingExp = researchExperimentSchema.parse(
      await (
        await router.request(`/api/research/v1/projects/${missingProj.id}/experiments`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Missing Asset Exp', analysisScript: PLAYBOOK_C_NHANES_ANALYSIS_SCRIPT }),
        })
      ).json(),
    )
    const missingVerify = await router.request(`/api/research/v1/experiments/${missingExp.id}/verify-and-bundle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ executeLocalPython: false, publishBundle: true, outputOverride: makeValidOutput() }),
    })
    expect(missingVerify.status).toBe(422)
    const missingBody = (await missingVerify.json()) as {
      error: { details: { verification: { layer1Checks: Array<{ code: string; status: string }> } } }
    }
    expect(
      missingBody.error.details.verification.layer1Checks.find(c => c.code === 'DATA_USAGE_POLICY_COMPLIANCE')?.status,
    ).toBe('fail')
  })

  it('H5 & Spec #5: enforces bundle immutability, manifest tampering detection (503), verified handoffs, project status & stale feasibility guards, CSV quoting, blob SHA check, Parquet end-to-end execution, and Layer 2 error isolation', async () => {
    // Inject a throwing Layer 2 external reviewer to verify Spec #5 error isolation!
    const throwingLayer2: IsolatedResearchReviewerLlmPort = {
      modelId: 'failing-external-llm-reviewer',
      reviewIsolatedReadOnly: async () => {
        throw new Error('Upstream LLM 503 Service Unavailable')
      },
    }
    const { router, dataGovernance, db, dir } = await setupStudioHarness({
      layer2Reviewer: throwingLayer2,
    })

    // 1. RFC-4180 CSV parser handles quoted commas & escaped quotes
    const parsedCsv = parseCsvTextToRows('SEQN,note,LBXGH\n101,"Diabetes, ""Type 2""",7.4\n102,"Normal, baseline",5.3\n')
    expect(parsedCsv).toEqual([
      { SEQN: 101, note: 'Diabetes, "Type 2"', LBXGH: 7.4 },
      { SEQN: 102, note: 'Normal, baseline', LBXGH: 5.3 },
    ])

    // 2. deriveBundleClassificationAndNature: mixed nature + redistribution=false propagation
    const mixedDerived = deriveBundleClassificationAndNature(
      [
        { assetId: 'obs', version: '1.0.0', alias: 'obs', role: 'primary', nature: 'observed', classification: 'public-deidentified' },
        { assetId: 'sim', version: '1.0.0', alias: 'sim', role: 'linked', nature: 'simulated', classification: 'synthetic' },
      ],
      [
        {
          entry: { assetId: 'obs', version: '1.0.0', alias: 'obs', role: 'primary', nature: 'observed', classification: 'public-deidentified' },
          licenseRedistribution: false,
        },
      ],
    )
    expect(mixedDerived.nature).toBe('mixed')
    expect(mixedDerived.redistribution).toBe(false)

    // 3. Create M5-compatible NHANES Gold Parquet asset (with `egfr_ckd_epi_2021` column!) in BlobStore
    const parquetTempPath = join(dir, 'nhanes-gold.parquet')
    const jsonSourcePath = join(dir, 'nhanes-gold-src.json')
    const parquetRows = buildNhanesCohortFixtureRows().map(({ eGFR, ...rest }) => ({
      ...rest,
      egfr_ckd_epi_2021: eGFR,
    }))
    await writeFile(jsonSourcePath, JSON.stringify(parquetRows), 'utf8')
    await withDuckDbConnection(async (conn) => {
      const srcPath = jsonSourcePath.replaceAll('\\', '/').replaceAll('\'', '\'\'')
      const dstPath = parquetTempPath.replaceAll('\\', '/').replaceAll('\'', '\'\'')
      await conn.run(`COPY (SELECT * FROM read_json_auto('${srcPath}')) TO '${dstPath}' (FORMAT PARQUET)`)
    })
    const parquetBytes = await readFile(parquetTempPath)
    const parquetBlobKey = 'datasets/open-nhanes-diabetes-ckd-gold-2021-2023/1.0.0/gold.parquet'
    const parquetMeta = await dataGovernance.blobStore.put(parquetBlobKey, new Uint8Array(parquetBytes), {
      contentType: 'application/octet-stream',
    })
    dataGovernance.catalog.registerAsset(
      clinMeshAssetManifestSchema.parse({
        schemaVersion: 'clinmesh.asset.v1',
        id: 'open-nhanes-diabetes-ckd-gold-2021-2023',
        version: '1.0.0',
        category: 'research',
        packKind: 'dataset-package',
        title: 'M5 NHANES Gold Parquet Cohort',
        classification: 'public-deidentified',
        origin: 'open-dataset',
        nature: 'observed',
        source: { publisher: 'CDC NCHS', sourceId: 'nhanes-gold-2021-2023', retrievedAt: '2026-12-01T00:00:00Z' },
        license: { id: 'CC0-1.0', redistribution: true },
        deidentification: {
          attestedBy: 'cdc-nchs',
          attestedAt: '2026-12-01T00:00:00Z',
          method: 'Public CDC NHANES',
          noDirectIdentifiers: true,
        },
        storage: {
          format: 'parquet',
          uri: `blob://${parquetBlobKey}`,
          sha256: parquetMeta.sha256,
          byteLength: parquetMeta.byteLength,
        },
        createdAt: '2026-12-01T00:00:00Z',
      }),
    )
    dataGovernance.catalog.registerContract(
      clinMeshDataContractSchema.parse({
        schemaVersion: 'clinmesh.contract.v1',
        id: 'open-nhanes-gold-contract',
        version: '1.0.0',
        assetId: 'open-nhanes-diabetes-ckd-gold-2021-2023',
        title: 'NHANES Gold Parquet Schema',
        fields: [
          { name: 'SEQN', type: 'integer', required: true, nullable: false, derivation: 'observed' },
          { name: 'WTMEC2YR', type: 'number', required: true, nullable: false, derivation: 'observed' },
          { name: 'SDMVSTRA', type: 'integer', required: true, nullable: false, derivation: 'observed' },
          { name: 'SDMVPSU', type: 'integer', required: true, nullable: false, derivation: 'observed' },
          { name: 'LBXGH', type: 'number', required: true, nullable: true, derivation: 'observed' },
          { name: 'LBXSCR', type: 'number', required: true, nullable: true, derivation: 'observed' },
          { name: 'egfr_ckd_epi_2021', type: 'number', required: true, nullable: true, derivation: 'derived' },
          { name: 'RIDAGEYR', type: 'integer', required: true, nullable: false, derivation: 'observed' },
          { name: 'RIAGENDR', type: 'integer', required: true, nullable: false, derivation: 'observed' },
        ],
        qualityRules: [],
      }),
    )

    // 4. Project status forgery rejection & stale feasibility clearing on protocol change
    const parquetProtocol = {
      ...buildPlaybookCNhanesProtocol({
        assetId: 'open-nhanes-diabetes-ckd-gold-2021-2023',
        version: '1.0.0',
      }),
      outcomeVariable: 'egfr_ckd_epi_2021',
    }
    const proj = researchProjectSchema.parse(
      await (
        await router.request('/api/research/v1/projects', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: 'Parquet NHANES Gold Study',
            protocol: parquetProtocol,
          }),
        })
      ).json(),
    )

    // Feasibility passes -> status becomes 'feasible'
    const feas = studyFeasibilityReportSchema.parse(
      await (
        await router.request(`/api/research/v1/projects/${proj.id}/feasibility`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        })
      ).json(),
    )
    expect(feas.feasible).toBe(true)

    // Manual transition to 'verified' or 'feasible' via PATCH MUST fail with 400
    expect(
      (
        await router.request(`/api/research/v1/projects/${proj.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ status: 'verified' }),
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await router.request(`/api/research/v1/projects/${proj.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ status: 'feasible' }),
        })
      ).status,
    ).toBe(400)

    // Modifying protocol via PATCH MUST clear stale feasibility and downgrade 'feasible' -> 'draft'
    const patchedProj = researchProjectSchema.parse(
      await (
        await router.request(`/api/research/v1/projects/${proj.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            protocol: {
              ...parquetProtocol,
              researchQuestion: 'Updated protocol research question',
            },
          }),
        })
      ).json(),
    )
    expect(patchedProj.feasibility).toBeNull()
    expect(patchedProj.status).toBe('draft')

    // 5. Execute Playbook C end-to-end on Parquet asset WITH throwing Layer 2 reviewer!
    const exp = researchExperimentSchema.parse(
      await (
        await router.request(`/api/research/v1/projects/${proj.id}/experiments`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: 'Parquet Gold E2E + Layer 2 Fallback',
            analysisScript: PLAYBOOK_C_NHANES_ANALYSIS_SCRIPT,
          }),
        })
      ).json(),
    )

    const verifyRes = await router.request(`/api/research/v1/experiments/${exp.id}/verify-and-bundle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        executeLocalPython: true,
        runLayer2Review: true,
        publishBundle: true,
      }),
    })
    expect(verifyRes.status).toBe(200)
    const verified = verifyAndBundleExperimentResponseSchema.parse(await verifyRes.json())
    expect(verified.bundlePublished).toBe(true)
    expect(verified.verification.layer1Passed).toBe(true)
    expect(verified.verification.overallPassed).toBe(true)
    expect(verified.verification.layer2Review?.isolatedContext).toBe(true)
    expect(verified.verification.layer2Review?.readOnlyVerified).toBe(true)
    expect(verified.verification.layer2Review?.modelId).toContain('deterministic-fallback')
    expect(verified.verification.layer2Review?.methodologyLimitations[0]).toContain('降级')

    // 6. Re-verifying an already-bundled experiment returns 409 immediately
    const reverifyRes = await router.request(`/api/research/v1/experiments/${exp.id}/verify-and-bundle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ executeLocalPython: true, publishBundle: false }),
    })
    expect(reverifyRes.status).toBe(409)

    // 7. Handoffs read from verified archive `outputs/metrics.json`, NOT mutable DB column!
    const originalMetricValue = verified.experiment.outputs!.metrics[0]!.value
    db.driver
      .prepare('UPDATE research_experiment SET outputs_json = ? WHERE id = ?')
      .run(
        JSON.stringify({
          ...verified.experiment.outputs!,
          metrics: [{ key: 'db_tampered', label: 'Tampered DB Metric', value: 999999, weighted: true }],
        }),
        exp.id,
      )
    const oaHandoff = researchOpenArtifactHandoffResponseSchema.parse(
      await (
        await router.request(`/api/research/v1/experiments/${exp.id}/handoff/open-artifact`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        })
      ).json(),
    )
    expect(oaHandoff.structuredMetrics[0]?.value).toBe(originalMetricValue)
    expect(oaHandoff.structuredMetrics.some(m => m.key === 'db_tampered')).toBe(false)

    // 8. Tampering with manifest.json in BlobStore triggers 503 BUNDLE_CORRUPTED
    const manifestBlobKey = verified.experiment.bundleBlobKey!
    await dataGovernance.blobStore.put(
      manifestBlobKey,
      new TextEncoder().encode('{"corrupted": true}\n'),
      { contentType: 'application/json' },
    )
    const corruptedRes = await router.request(`/api/research/v1/experiments/${exp.id}/bundle`)
    expect(corruptedRes.status).toBe(503)
    const corruptedBody = (await corruptedRes.json()) as { error: { code: string } }
    expect(corruptedBody.error.code).toBe('BUNDLE_CORRUPTED')

    // 9. Tampered primary dataset blob SHA returns 503 DATASET_CORRUPTED before execution
    await dataGovernance.blobStore.put(
      parquetBlobKey,
      new TextEncoder().encode('corrupted-parquet-bytes'),
      { contentType: 'application/octet-stream' },
    )
    const expCorruptDataset = researchExperimentSchema.parse(
      await (
        await router.request(`/api/research/v1/projects/${proj.id}/experiments`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: 'Corrupted Dataset SHA Guard',
            analysisScript: PLAYBOOK_C_NHANES_ANALYSIS_SCRIPT,
          }),
        })
      ).json(),
    )
    const corruptDatasetRes = await router.request(
      `/api/research/v1/experiments/${expCorruptDataset.id}/verify-and-bundle`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ executeLocalPython: true, publishBundle: true }),
      },
    )
    expect(corruptDatasetRes.status).toBe(503)
    const corruptDatasetBody = (await corruptDatasetRes.json()) as { error: { code: string } }
    expect(corruptDatasetBody.error.code).toBe('DATASET_CORRUPTED')

    // 10. Orphan blob rollback: if catalog.registerAsset throws during publishBundle, written blobs are rolled back!
    const rollbackBlobStore = new LocalFsBlobStore(join(dir, 'rollback-blobs'))
    const failingCatalog = {
      getAsset: () => undefined,
      registerAsset: () => {
        throw new Error('Simulated catalog SQLite write failure')
      },
    }
    const rollbackBundleService = new ResearchBundleService({
      dataGovernance: {
        blobStore: rollbackBlobStore,
        catalog: failingCatalog,
      } as unknown as typeof dataGovernance,
    })
    await expect(
      rollbackBundleService.publishBundle({
        actor: makeActor(),
        project: patchedProj,
        experiment: { ...verified.experiment, experimentNumber: 99 },
        datasetLock: verified.experiment.datasetLock,
        outputs: verified.experiment.outputs!,
        verification: verified.verification,
        reproducibilityHash: verified.experiment.reproducibilityHash!,
        bundleVersion: '9.9.9',
      }),
    ).rejects.toThrow(/Simulated catalog SQLite write failure/)
    expect(await rollbackBlobStore.list('research-bundles/')).toHaveLength(0)
  })
})
