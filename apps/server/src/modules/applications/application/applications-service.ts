import { createHash, randomUUID } from 'node:crypto'
import {
  APP_BUDGETS,
  APP_MANIFEST_SCHEMA_VERSION,
  APP_PACKAGE_SCHEMA_VERSION,
  appManifestSchema,
  appPackagePayloadSchema,
  appPlatformCapabilitiesSchema,
  resolveAnalyticalQueryDatasetKey,
  type AnalyticalBatchQueryResponse,
  type AnalyticalModelDescriptor,
  type AnalyticalQueryDefinition,
  type AppDetailResponse,
  type AppManifest,
  type AppPackageImportPreflightResponse,
  type AppPackagePayload,
  type AppPlatformAnalyticsRequest,
  type AppPlatformAnalyticsResponse,
  type AppPlatformAvailability,
  type AppPlatformCapabilities,
  type AppPlatformComputeRequest,
  type AppPlatformComputeResponse,
  type AppPlatformResearchRequest,
  type AppPlatformResearchResponse,
  type AppPlatformRetrievalRequest,
  type AppPlatformRetrievalResponse,
  type AppSourceExportResponse,
  type AppSummary,
  type AppTelemetryEventRequest,
  type AppTelemetrySummary,
  type AppValidationReport,
  type ClinicalPlaybookSummary,
  type CompileAppTsxResponse,
} from '@clinmesh/contracts/applications'
import type { ArtifactSource } from '@clinmesh/contracts/artifacts'
import { AUTHORIZED_COMPUTE_ROLE_CODES } from '@clinmesh/contracts/compute-job'
import { OPENUI_LIBRARY_VERSION } from '@clinmesh/contracts/openui'
import type { RetrievalProviderId } from '@clinmesh/contracts/retrieval'
import type { DataCatalogStore } from '@clinmesh/data-foundation/catalog'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'
import {
  AnalyticsError,
  resolveDatasetKeyToTarget,
  validateMosaicSandboxSql,
  type AnalyticsPort,
} from '../../analytics/ports.ts'
import { validateClinicalApp } from '../domain/app-validator.ts'
import { BUILT_IN_APP_TEMPLATES, type BuiltInAppTemplate } from '../domain/built-in-apps.ts'
import { SemanticCompileError } from '../domain/semantic-compiler.ts'
import { AnalyticalQueryEngine } from '../infra/analytical-query-engine.ts'
import { ApplicationsRepository, computeAppContentHash } from '../infra/applications-repository.ts'
import { compileSandboxTsxApp } from '../infra/tsx-sandbox-compiler.ts'
import type {
  ApplicationsActorContext,
  ApplicationsComputeReadBridge,
  ApplicationsPort,
  ApplicationsReadPort,
  ApplicationsResearchReadBridge,
  ApplicationsRetrievalReadBridge,
} from '../ports.ts'

export class ApplicationsError extends Error {
  readonly code: string
  readonly status: 400 | 401 | 403 | 404 | 408 | 409 | 422 | 500 | 503
  readonly details?: unknown

  constructor(
    code: string,
    message: string,
    status: 400 | 401 | 403 | 404 | 408 | 409 | 422 | 500 | 503 = 400,
    details?: unknown,
  ) {
    super(message)
    this.name = 'ApplicationsError'
    this.code = code
    this.status = status
    this.details = details
  }
}

const AUTHORIZED_COMPUTE_ROLES = new Set<string>(AUTHORIZED_COMPUTE_ROLE_CODES)
const LOCAL_ONLY_RETRIEVAL_PROVIDERS: readonly RetrievalProviderId[] = [
  'local-guidelines',
  'local-library',
]
const LOCAL_ONLY_RETRIEVAL_PROVIDER_SET = new Set<string>(LOCAL_ONLY_RETRIEVAL_PROVIDERS)
const RESEARCH_READ_ROLES = new Set<string>([
  'administrator',
  'outpatient-doctor',
  'inpatient-doctor',
  'medical-records',
  'triage-nurse',
  'ward-nurse',
  'pharmacist',
  'lab-technician',
  'radiologist',
])

const COMPUTE_REDACTED_PATH_KEYS = new Set([
  'workDir',
  'stdoutPath',
  'stderrPath',
  'lockedEnvDir',
  'resolvedDataRoots',
  'allowedDataRoots',
  'artifactRoot',
])

function redactComputePaths(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactComputePaths)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (COMPUTE_REDACTED_PATH_KEYS.has(k)) continue
      out[k] = redactComputePaths(v)
    }
    return out
  }
  return value
}

function sanitizeRetrievalQueryForPhi(rawQuery: string): string {
  return rawQuery
    // Chinese 18-digit national ID
    .replaceAll(/\b\d{17}[\dXx]\b/g, ' ')
    // Mainland Chinese mobile phone
    .replaceAll(/(?<!\d)1[3-9]\d{9}(?!\d)/g, ' ')
    // Email addresses
    .replaceAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, ' ')
    // MRN / patient / encounter synthetic identifiers
    .replaceAll(/\b(?:MRN|PAT|ENC|CASE|ADM)[-_]?\d{3,16}\b/gi, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim()
}

function resolveEffectiveCapabilities(manifest: AppManifest): AppPlatformCapabilities {
  return appPlatformCapabilitiesSchema.parse(manifest.capabilities ?? {})
}

function slugifyTitle(title: string): string {
  const ascii = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 42)
  const base = ascii.length >= 2 ? ascii : 'clinical-app'
  return `${base}-${randomUUID().slice(0, 6)}`
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJsonValue)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const next = (value as Record<string, unknown>)[key]
      if (next !== undefined) out[key] = canonicalizeJsonValue(next)
    }
    return out
  }
  return value
}

interface SignedAppPackageEnvelope {
  readonly schemaVersion: typeof APP_PACKAGE_SCHEMA_VERSION
  readonly packKind: 'app-package'
  readonly packId: string
  readonly version: string
  readonly containsClinicalRowData: false
  readonly containsCaseTruth: false
  readonly manifest: AppManifest
  readonly sourceFiles: Readonly<Record<string, string>>
  readonly provenance: AppPackagePayload['provenance']
}

function computePackageSha256(envelope: SignedAppPackageEnvelope): string {
  const normalizedManifest = appManifestSchema.parse(envelope.manifest)
  return createHash('sha256')
    .update(JSON.stringify(canonicalizeJsonValue({
      schemaVersion: envelope.schemaVersion,
      packKind: envelope.packKind,
      packId: envelope.packId,
      version: envelope.version,
      containsClinicalRowData: envelope.containsClinicalRowData,
      containsCaseTruth: envelope.containsCaseTruth,
      manifest: normalizedManifest,
      sourceFiles: envelope.sourceFiles,
      provenance: envelope.provenance,
    })))
    .digest('hex')
}

function defaultStarterManifest(input: {
  readonly slug: string
  readonly title: string
  readonly specialty: string
  readonly runtimeMode: 'host-native' | 'sandbox-tsx'
}): { manifest: AppManifest; sourceFiles: Record<string, string> } {
  if (input.runtimeMode === 'sandbox-tsx') {
    const starterTsx = `import React, { useMemo, useState } from 'react'
import { AppBadge, AppBarChart, AppButton, AppCard, AppSelect, AppStat, useAppAction, useAppContext, useAppQuery } from '@clinmesh/app-sdk'

export default function CustomClinicalApp() {
  const ctx = useAppContext()
  const actions = useAppAction()
  const [groupBy, setGroupBy] = useState<'risk_tier' | 'regimen_group'>('risk_tier')

  const query = useMemo(() => ({
    id: 'starter_cohort_q',
    title: '自定义队列分组统计',
    model: 'specialty_diabetes_cohort' as const,
    dimensions: [groupBy],
    measures: [
      { id: 'n', label: '例数', agg: 'count' as const },
      { id: 'avg_hba1c', label: 'HbA1c 均值', agg: 'avg' as const, field: 'hba1c_pct', precision: 2 },
    ],
    filters: [],
    orderBy: [{ field: 'n', direction: 'desc' as const }],
    limit: 20,
  }), [groupBy])

  const { data, loading, reload } = useAppQuery(query)
  const rows = data?.rows ?? []

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <AppCard
        title=${JSON.stringify(input.title)}
        subtitle={\`工作区：\${ctx.workspaceId} · Epoch：\${ctx.epoch}\`}
        badge={<AppBadge tone="info">React 19 Sandbox</AppBadge>}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'flex-end' }}>
          <AppSelect
            label="分组维度"
            value={groupBy}
            onChange={(v) => setGroupBy(v as 'risk_tier' | 'regimen_group')}
            options={[
              { value: 'risk_tier', label: '按风险分层' },
              { value: 'regimen_group', label: '按降糖方案组' },
            ]}
          />
          <AppButton onClick={reload} variant="secondary">刷新数据</AppButton>
          <AppButton onClick={() => actions.openAssistant('请帮我解读当前队列分组结果，并给出随访建议。')}>交给临床助手</AppButton>
        </div>
      </AppCard>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10 }}>
        <AppStat label="分组数量" value={loading ? '…' : String(rows.length)} />
        <AppStat label="样本总量 N" value={loading ? '…' : String(data?.profile.sampleSizeN ?? 0)} unit="例" />
      </div>
      <AppCard title="各分组例数分布">
        <AppBarChart items={rows.map(r => ({ label: String(r[groupBy] ?? '未知'), value: Number(r.n ?? 0), unit: '例' }))} />
      </AppCard>
    </div>
  )
}
`
    return {
      manifest: {
        schemaVersion: APP_MANIFEST_SCHEMA_VERSION,
        slug: input.slug,
        title: input.title,
        subtitle: '自定义隔离 React 19 TSX 临床分析应用',
        description: '使用 React 19 TSX + @clinmesh/app-sdk + SEP-1865 App Bridge 构建的安全沙箱应用。',
        specialty: input.specialty,
        tags: ['自定义应用', 'React 19 TSX'],
        runtimeMode: 'sandbox-tsx',
        allowedRoles: [],
        declaredOperations: [],
        capabilities: appPlatformCapabilitiesSchema.parse({}),
        clinicalDisclaimer: '本临床分析应用仅用于仿真教学与辅助决策分析，不替代正式临床诊断、医嘱签发或生产医疗软件。',
        dependencies: {
          openUiLibraryVersion: OPENUI_LIBRARY_VERSION,
          datasetModels: ['specialty_diabetes_cohort'],
          catalogDatasets: [],
          diseasePackSpecialties: [],
          playbookIds: ['app-builder-sandbox-tsx'],
        },
        queries: [],
        pages: [
          {
            id: 'main',
            title: '交互应用视图',
            icon: 'code',
            blocks: [
              {
                id: 'sandbox-main',
                type: 'sandbox-tsx',
                title: input.title,
                entryFile: 'src/App.tsx',
                minHeightPx: 480,
              },
            ],
          },
        ],
      },
      sourceFiles: { 'src/App.tsx': starterTsx },
    }
  }

  return {
    manifest: {
      schemaVersion: APP_MANIFEST_SCHEMA_VERSION,
      slug: input.slug,
      title: input.title,
      subtitle: '多页受信原生 React 临床分析应用',
      description: '通过声明式 App Manifest + Analytical Query + OpenUI 区块组合构建的跨 Epoch 临床应用。',
      specialty: input.specialty,
      tags: ['自定义应用', '原生 React'],
      runtimeMode: 'host-native',
      allowedRoles: [],
      declaredOperations: [],
      capabilities: appPlatformCapabilitiesSchema.parse({}),
      clinicalDisclaimer: '本临床分析应用仅用于仿真教学与辅助决策分析，不替代正式临床诊断、医嘱签发或生产医疗软件。',
      dependencies: {
        openUiLibraryVersion: OPENUI_LIBRARY_VERSION,
        datasetModels: ['his_encounters', 'specialty_diabetes_cohort'],
        catalogDatasets: [],
        diseasePackSpecialties: [],
        playbookIds: ['app-builder-manifest-authoring'],
      },
      queries: [
        {
          id: 'overview_stats',
          title: '开源糖尿病队列概览',
          model: 'specialty_diabetes_cohort',
          dimensions: [],
          measures: [
            { id: 'total_n', label: '队列总例数', agg: 'count' },
            { id: 'avg_hba1c', label: 'HbA1c 均值', agg: 'avg', field: 'hba1c_pct', precision: 2 },
            { id: 'ctrl_rate', label: 'HbA1c 达标率', agg: 'ratio', field: 'hba1c_pct', numeratorThresholdOp: 'lt', numeratorThresholdValue: 7.0, precision: 1 },
          ],
          filters: [],
          orderBy: [],
          limit: 1,
        },
        {
          id: 'by_risk',
          title: '按风险分层汇总',
          model: 'specialty_diabetes_cohort',
          dimensions: ['risk_tier'],
          measures: [
            { id: 'n', label: '例数', agg: 'count' },
            { id: 'avg_hba1c', label: 'HbA1c 均值 (%)', agg: 'avg', field: 'hba1c_pct', precision: 2 },
          ],
          filters: [],
          orderBy: [{ field: 'n', direction: 'desc' }],
          limit: 10,
        },
      ],
      pages: [
        {
          id: 'overview',
          title: '应用总览',
          icon: 'activity',
          blocks: [
            {
              id: 'kpi-overview',
              type: 'kpi-grid',
              title: '核心指标概览',
              queryId: 'overview_stats',
              items: [
                { label: '样本量 N', field: 'total_n', unit: '例', format: 'integer' },
                { label: 'HbA1c 均值', field: 'avg_hba1c', unit: '%', tone: 'info' },
                { label: 'HbA1c 达标率', field: 'ctrl_rate', unit: '%', tone: 'success', format: 'percent' },
              ],
            },
            {
              id: 'chart-risk',
              type: 'chart',
              title: '各风险分层例数分布',
              queryId: 'by_risk',
              kind: 'bar',
              xField: 'risk_tier',
              yUnit: '例',
              series: [{ field: 'n', label: '例数', unit: '例' }],
            },
          ],
        },
      ],
    },
    sourceFiles: {},
  }
}

export class ApplicationsService implements ApplicationsPort {
  readonly #repo: ApplicationsRepository
  readonly #analytics: AnalyticsPort | undefined
  readonly #fallbackEngine: AnalyticalQueryEngine | undefined
  readonly #readPort: ApplicationsReadPort
  readonly #builtInById: ReadonlyMap<string, BuiltInAppTemplate>
  readonly #builtInCompiledCache = new Map<string, string>()
  #researchBridge: ApplicationsResearchReadBridge | undefined
  #retrievalBridge: ApplicationsRetrievalReadBridge | undefined
  #computeBridge: ApplicationsComputeReadBridge | undefined

  constructor(options: {
    readonly database: ClinMeshDatabase
    readonly runtimeDataDir: string
    readonly catalogStore?: DataCatalogStore | undefined
    readonly readPort: ApplicationsReadPort
    readonly analytics?: AnalyticsPort | undefined
  }) {
    this.#repo = new ApplicationsRepository(options.database)
    this.#analytics = options.analytics
    this.#fallbackEngine = options.analytics === undefined
      ? new AnalyticalQueryEngine({
          runtimeDataDir: options.runtimeDataDir,
          catalogStore: options.catalogStore,
          readPort: options.readPort,
        })
      : undefined
    this.#readPort = options.readPort
    this.#builtInById = new Map(BUILT_IN_APP_TEMPLATES.map(t => [t.appId, t]))
  }

  #builtInSummary(tpl: BuiltInAppTemplate, workspaceId: string): AppSummary {
    return {
      appId: tpl.appId,
      workspaceId,
      slug: tpl.manifest.slug,
      title: tpl.manifest.title,
      ...(tpl.manifest.subtitle ? { subtitle: tpl.manifest.subtitle } : {}),
      description: tpl.manifest.description,
      specialty: tpl.manifest.specialty,
      tags: [...tpl.manifest.tags],
      runtimeMode: tpl.manifest.runtimeMode,
      shareScope: 'built-in',
      ownerActorId: 'system:clinmesh',
      allowedRoles: [...tpl.manifest.allowedRoles],
      forkedFromAppId: null,
      publishedVersionNumber: 1,
      latestVersionNumber: 1,
      hasUnpublishedDraft: false,
      pageCount: tpl.manifest.pages.length,
      queryCount: tpl.manifest.queries.length,
      createdAt: '2026-12-03T00:00:00.000Z',
      updatedAt: '2026-12-03T00:00:00.000Z',
    }
  }

  #canReadStoredApp(actor: ApplicationsActorContext, summary: AppSummary): boolean {
    if (summary.shareScope === 'built-in') return true
    if (summary.ownerActorId === actor.actorId) return true
    if (actor.roleCode === 'administrator') return true
    if (summary.shareScope === 'workspace') {
      return summary.allowedRoles.length === 0 || summary.allowedRoles.includes(actor.roleCode)
    }
    return false
  }

  #canEditStoredApp(actor: ApplicationsActorContext, summary: AppSummary): boolean {
    if (summary.shareScope === 'built-in') return false
    if (summary.ownerActorId === actor.actorId) return true
    return actor.roleCode === 'administrator'
  }

  #runValidation(
    actor: ApplicationsActorContext,
    manifest: AppManifest,
    sourceFiles: Readonly<Record<string, string>>,
    published?: { manifest: AppManifest; sourceFiles: Readonly<Record<string, string>> } | null,
  ): AppValidationReport {
    const installedPacks = this.#readPort.listInstalledDiseasePacks()
    const installedSpecialties = new Set(installedPacks.map(p => p.specialty))
    const playbooks = new Set(this.#readPort.listPlaybooks().map(p => p.id))
    return validateClinicalApp({
      manifest,
      sourceFiles,
      publishedManifest: published?.manifest ?? null,
      publishedSourceFiles: published?.sourceFiles ?? null,
      actorRoleCode: actor.roleCode,
      availableModelIds: this.#analytics?.getAvailableModelIds() ?? this.#fallbackEngine!.getAvailableModelIds(),
      availablePlaybookIds: playbooks,
      installedDiseasePackSpecialties: installedSpecialties,
      activeHospitalPackVersion: this.#readPort.getHospitalPackVersion({
        workspaceId: actor.workspaceId,
        epoch: actor.epoch,
      }),
      validateOpenUiProgram: (program, opts) => this.#readPort.validateOpenUiProgram(program, opts),
    })
  }

  #assertCanReadApp(actor: ApplicationsActorContext, appId: string): void {
    if (this.#builtInById.has(appId)) return
    const def = this.#repo.getDefinition(actor.workspaceId, appId)
    if (!def) {
      throw new ApplicationsError('APP_NOT_FOUND', `未找到应用 "${appId}"。`, 404)
    }
    const rec = this.#repo.getVersionRecord(actor.workspaceId, appId, def.latest_version_number)
    if (!rec || !this.#canReadStoredApp(actor, rec.summary)) {
      throw new ApplicationsError('APP_FORBIDDEN', '当前账号无权访问该应用。', 403)
    }
  }

  async #compileSandboxBundleIfNeeded(
    manifest: AppManifest,
    sourceFiles: Readonly<Record<string, string>>,
    strict: boolean,
  ): Promise<string | null> {
    const needsSandboxBundle = manifest.runtimeMode === 'sandbox-tsx'
      || manifest.pages.some(p => p.blocks.some(b => b.type === 'sandbox-tsx'))
    if (!needsSandboxBundle) return null
    const entryBlock = manifest.pages.flatMap(p => p.blocks).find(b => b.type === 'sandbox-tsx')
    const compiled = await compileSandboxTsxApp({
      entryFile: entryBlock?.type === 'sandbox-tsx' ? entryBlock.entryFile : 'src/App.tsx',
      sourceFiles,
    })
    if (!compiled.ok || !compiled.bundleHtml) {
      if (strict) {
        throw new ApplicationsError(
          'APP_TSX_COMPILE_FAILED',
          `沙箱 TSX 编译失败：${compiled.diagnostics.slice(0, 2).map(d => d.message).join(' ')}`,
          422,
          compiled.diagnostics,
        )
      }
      return null
    }
    return compiled.bundleHtml
  }

  #matchDiseasePacksForManifest(manifest: AppManifest) {
    const all = this.#readPort.listInstalledDiseasePacks()
    const wanted = new Set([manifest.specialty, ...manifest.dependencies.diseasePackSpecialties])
    return all.filter(p => wanted.has(p.specialty))
  }

  async #getBuiltInCompiledBundle(tpl: BuiltInAppTemplate): Promise<string | null> {
    if (tpl.manifest.runtimeMode !== 'sandbox-tsx') return null
    const cached = this.#builtInCompiledCache.get(tpl.appId)
    if (cached) return cached
    const bundleHtml = await this.#compileSandboxBundleIfNeeded(tpl.manifest, tpl.sourceFiles, false)
    if (bundleHtml) {
      this.#builtInCompiledCache.set(tpl.appId, bundleHtml)
      return bundleHtml
    }
    return null
  }

  async listApps(actor: ApplicationsActorContext): Promise<{
    readonly apps: readonly AppSummary[]
    readonly models: readonly AnalyticalModelDescriptor[]
    readonly playbooks: readonly ClinicalPlaybookSummary[]
  }> {
    const stored = this.#repo
      .listByWorkspace(actor.workspaceId)
      .filter(summary => this.#canReadStoredApp(actor, summary))
    const builtIns = BUILT_IN_APP_TEMPLATES.map(tpl => this.#builtInSummary(tpl, actor.workspaceId))
    let models: readonly AnalyticalModelDescriptor[] = []
    try {
      models = await this.listModels(actor)
    } catch (error) {
      if (!(error instanceof AnalyticsError && error.code === 'ANALYTICS_FORBIDDEN')) {
        throw error
      }
    }
    const playbooks = this.#readPort.listPlaybooks()
    return {
      apps: [...stored, ...builtIns],
      models,
      playbooks,
    }
  }

  async getAppDetail(
    actor: ApplicationsActorContext,
    appId: string,
    versionNumber?: number,
  ): Promise<AppDetailResponse> {
    const builtIn = this.#builtInById.get(appId)
    if (builtIn) {
      const summary = this.#builtInSummary(builtIn, actor.workspaceId)
      const compiledBundleHtml = await this.#getBuiltInCompiledBundle(builtIn)
      const contentHash = computeAppContentHash(builtIn.manifest, builtIn.sourceFiles)
      const version = {
        versionId: `${builtIn.appId}:v1`,
        appId: builtIn.appId,
        versionNumber: 1,
        status: 'published' as const,
        changeSummary: 'ClinMesh 官方内置专病与应用平台模板',
        contentHash,
        authoredByActorId: 'system:clinmesh',
        authoredByKind: 'system' as const,
        hasCompiledBundle: compiledBundleHtml !== null,
        createdAt: '2026-12-03T00:00:00.000Z',
        publishedAt: '2026-12-03T00:00:00.000Z',
      }
      return {
        app: summary,
        activeVersion: version,
        manifest: builtIn.manifest,
        sourceFiles: { ...builtIn.sourceFiles },
        compiledBundleHtml,
        versions: [version],
        validation: this.#runValidation(actor, builtIn.manifest, builtIn.sourceFiles, {
          manifest: builtIn.manifest,
          sourceFiles: builtIn.sourceFiles,
        }),
        telemetry: this.#repo.getTelemetrySummary(actor.workspaceId, builtIn.appId),
        matchedDiseasePacks: this.#matchDiseasePacksForManifest(builtIn.manifest),
        platformAvailability: this.getPlatformAvailability(),
        canEdit: false,
        canPublishPersonal: false,
        canPublishWorkspace: false,
      }
    }

    const record = this.#repo.getVersionRecord(actor.workspaceId, appId, versionNumber)
    if (!record) {
      throw new ApplicationsError('APP_NOT_FOUND', `未找到应用 "${appId}"。`, 404)
    }
    if (!this.#canReadStoredApp(actor, record.summary)) {
      throw new ApplicationsError('APP_FORBIDDEN', '当前账号无权访问该私有或受限共享应用。', 403)
    }
    const published = this.#repo.getPublishedVersionRecord(actor.workspaceId, appId)
    const versions = this.#repo.listVersions(appId)
    const canEdit = this.#canEditStoredApp(actor, record.summary)
    return {
      app: record.summary,
      activeVersion: record.version,
      manifest: record.manifest,
      sourceFiles: record.sourceFiles,
      compiledBundleHtml: record.compiledBundleHtml,
      versions,
      validation: this.#runValidation(
        actor,
        record.manifest,
        record.sourceFiles,
        published ? { manifest: published.manifest, sourceFiles: published.sourceFiles } : null,
      ),
      telemetry: this.#repo.getTelemetrySummary(actor.workspaceId, appId),
      matchedDiseasePacks: this.#matchDiseasePacksForManifest(record.manifest),
      platformAvailability: this.getPlatformAvailability(),
      canEdit,
      canPublishPersonal: canEdit,
      canPublishWorkspace: canEdit && actor.roleCode === 'administrator',
    }
  }

  async createApp(
    actor: ApplicationsActorContext,
    input: {
      readonly title: string
      readonly slug?: string | undefined
      readonly specialty?: string | undefined
      readonly runtimeMode?: 'host-native' | 'sandbox-tsx' | undefined
      readonly manifest?: AppManifest | undefined
      readonly sourceFiles?: Record<string, string> | undefined
      readonly changeSummary?: string | undefined
      readonly authoredByKind?: 'human' | 'agent' | undefined
    },
  ): Promise<AppDetailResponse> {
    const runtimeMode = input.manifest?.runtimeMode ?? input.runtimeMode ?? 'host-native'
    const specialty = input.manifest?.specialty ?? input.specialty ?? 'general'
    const slug = input.manifest?.slug ?? input.slug ?? slugifyTitle(input.title)
    const uniqueSlug = this.#repo.findBySlug(actor.workspaceId, slug)
      ? `${slug.slice(0, 50)}-${randomUUID().slice(0, 6)}`
      : slug

    const starter = input.manifest
      ? {
          manifest: { ...input.manifest, slug: uniqueSlug, title: input.title },
          sourceFiles: input.sourceFiles ?? {},
        }
      : defaultStarterManifest({
          slug: uniqueSlug,
          title: input.title,
          specialty,
          runtimeMode,
        })

    const compiledBundleHtml = Object.keys(starter.sourceFiles).length > 0
      ? await this.#compileSandboxBundleIfNeeded(starter.manifest, starter.sourceFiles, false)
      : null

    const appId = `app-${randomUUID().slice(0, 12)}`
    this.#repo.createApp({
      appId,
      workspaceId: actor.workspaceId,
      ownerActorId: actor.actorId,
      shareScope: 'personal',
      forkedFromAppId: null,
      manifest: starter.manifest,
      sourceFiles: starter.sourceFiles,
      compiledBundleHtml,
      changeSummary: input.changeSummary ?? '新建个人临床应用草稿',
      authoredByKind: input.authoredByKind ?? 'human',
      publishImmediately: false,
    })

    return this.getAppDetail(actor, appId, 1)
  }

  async forkApp(
    actor: ApplicationsActorContext,
    sourceAppId: string,
    input: { readonly title?: string | undefined; readonly slug?: string | undefined },
  ): Promise<AppDetailResponse> {
    const source = await this.getAppDetail(actor, sourceAppId)
    const nextTitle = input.title?.trim() || `${source.manifest.title}（个人副本）`
    const rawSlug = input.slug ?? slugifyTitle(`${source.manifest.slug}-fork`)
    const uniqueSlug = this.#repo.findBySlug(actor.workspaceId, rawSlug)
      ? `${rawSlug.slice(0, 50)}-${randomUUID().slice(0, 6)}`
      : rawSlug

    const forkedManifest: AppManifest = {
      ...source.manifest,
      slug: uniqueSlug,
      title: nextTitle,
    }
    const appId = `app-${randomUUID().slice(0, 12)}`
    this.#repo.createApp({
      appId,
      workspaceId: actor.workspaceId,
      ownerActorId: actor.actorId,
      shareScope: 'personal',
      forkedFromAppId: sourceAppId,
      manifest: forkedManifest,
      sourceFiles: source.sourceFiles,
      compiledBundleHtml: source.compiledBundleHtml,
      changeSummary: `基于「${source.manifest.title}」Fork 创建个人草稿`,
      authoredByKind: 'human',
      publishImmediately: false,
    })

    return this.getAppDetail(actor, appId, 1)
  }

  async saveDraft(
    actor: ApplicationsActorContext,
    appId: string,
    input: {
      readonly manifest: AppManifest
      readonly sourceFiles?: Record<string, string> | undefined
      readonly changeSummary?: string | undefined
      readonly authoredByKind?: 'human' | 'agent' | undefined
      readonly compileTsx?: boolean | undefined
    },
  ): Promise<AppDetailResponse> {
    if (this.#builtInById.has(appId)) {
      throw new ApplicationsError('BUILTIN_READ_ONLY', '内置只读模板不可直接修改，请先点击 Fork 生成个人应用。', 403)
    }
    const latest = this.#repo.getVersionRecord(actor.workspaceId, appId, this.#repo.getDefinition(actor.workspaceId, appId)?.latest_version_number)
    if (!latest) {
      throw new ApplicationsError('APP_NOT_FOUND', `未找到应用 "${appId}"。`, 404)
    }
    if (!this.#canEditStoredApp(actor, latest.summary)) {
      throw new ApplicationsError('APP_FORBIDDEN', '当前账号无权编辑该应用。', 403)
    }

    const nextSourceFiles = input.sourceFiles ?? latest.sourceFiles
    const nextManifest: AppManifest = {
      ...input.manifest,
      slug: latest.summary.slug,
    }

    const shouldCompile = input.compileTsx
      || nextManifest.runtimeMode === 'sandbox-tsx'
      || nextManifest.pages.some(p => p.blocks.some(b => b.type === 'sandbox-tsx'))
    const compiledBundleHtml = shouldCompile && Object.keys(nextSourceFiles).length > 0
      ? await this.#compileSandboxBundleIfNeeded(nextManifest, nextSourceFiles, false)
      : latest.compiledBundleHtml

    const saved = this.#repo.saveNewDraftVersion({
      workspaceId: actor.workspaceId,
      appId,
      actorId: actor.actorId,
      manifest: nextManifest,
      sourceFiles: nextSourceFiles,
      compiledBundleHtml,
      changeSummary: input.changeSummary ?? '更新应用草稿',
      authoredByKind: input.authoredByKind ?? 'human',
    })

    return this.getAppDetail(actor, appId, saved.version.versionNumber)
  }

  async validateApp(
    actor: ApplicationsActorContext,
    appId: string,
    override?: {
      readonly manifest?: AppManifest | undefined
      readonly sourceFiles?: Record<string, string> | undefined
    },
  ): Promise<AppValidationReport> {
    const detail = await this.getAppDetail(actor, appId, this.#repo.getDefinition(actor.workspaceId, appId)?.latest_version_number)
    const published = this.#repo.getPublishedVersionRecord(actor.workspaceId, appId)
    return this.#runValidation(
      actor,
      override?.manifest ?? detail.manifest,
      override?.sourceFiles ?? detail.sourceFiles,
      published ? { manifest: published.manifest, sourceFiles: published.sourceFiles } : null,
    )
  }

  async compileTsx(
    _actor: ApplicationsActorContext,
    input: { readonly entryFile?: string | undefined; readonly sourceFiles: Record<string, string> },
  ): Promise<CompileAppTsxResponse> {
    return compileSandboxTsxApp({
      entryFile: input.entryFile ?? 'src/App.tsx',
      sourceFiles: input.sourceFiles,
    })
  }

  async publishApp(
    actor: ApplicationsActorContext,
    appId: string,
    input: {
      readonly versionNumber?: number | undefined
      readonly shareScope: 'personal' | 'workspace'
      readonly allowedRoles?: readonly string[] | undefined
    },
  ): Promise<AppDetailResponse> {
    if (this.#builtInById.has(appId)) {
      throw new ApplicationsError('BUILTIN_READ_ONLY', '内置模板无需重复发布。', 403)
    }
    const def = this.#repo.getDefinition(actor.workspaceId, appId)
    if (!def) {
      throw new ApplicationsError('APP_NOT_FOUND', `未找到应用 "${appId}"。`, 404)
    }
    const targetVersionNumber = input.versionNumber ?? def.latest_version_number
    const target = this.#repo.getVersionRecord(actor.workspaceId, appId, targetVersionNumber)
    if (!target) {
      throw new ApplicationsError('APP_VERSION_NOT_FOUND', `未找到版本 v${targetVersionNumber}。`, 404)
    }
    if (!this.#canEditStoredApp(actor, target.summary)) {
      throw new ApplicationsError('APP_FORBIDDEN', '当前账号无权发布该应用。', 403)
    }
    if (input.shareScope === 'workspace' && actor.roleCode !== 'administrator') {
      throw new ApplicationsError(
        'WORKSPACE_PUBLISH_ADMIN_ONLY',
        '发布为工作区共享应用（workspace）须由管理员（administrator）审批发布；医生/药师/护士可先发布为个人应用（personal）。',
        403,
      )
    }

    const published = this.#repo.getPublishedVersionRecord(actor.workspaceId, appId)
    const validation = this.#runValidation(
      actor,
      target.manifest,
      target.sourceFiles,
      published ? { manifest: published.manifest, sourceFiles: published.sourceFiles } : null,
    )
    if (!validation.ok) {
      throw new ApplicationsError(
        'APP_VALIDATION_FAILED',
        `发布前静态体检未通过（${validation.errorCount} 项阻断错误）：${validation.issues.filter(i => i.severity === 'error').slice(0, 2).map(i => i.message).join(' ')}`,
        422,
        validation,
      )
    }

    const compiledBundleHtml = await this.#compileSandboxBundleIfNeeded(target.manifest, target.sourceFiles, true)
      ?? target.compiledBundleHtml

    this.#repo.publishVersion({
      workspaceId: actor.workspaceId,
      appId,
      versionNumber: targetVersionNumber,
      shareScope: input.shareScope,
      allowedRoles: input.allowedRoles,
      compiledBundleHtml,
    })

    return this.getAppDetail(actor, appId, targetVersionNumber)
  }

  async rollbackApp(
    actor: ApplicationsActorContext,
    appId: string,
    input: { readonly targetVersionNumber: number; readonly reason?: string | undefined },
  ): Promise<AppDetailResponse> {
    if (this.#builtInById.has(appId)) {
      throw new ApplicationsError('BUILTIN_READ_ONLY', '内置模板不可回滚。', 403)
    }
    const def = this.#repo.getDefinition(actor.workspaceId, appId)
    if (!def) throw new ApplicationsError('APP_NOT_FOUND', `未找到应用 "${appId}"。`, 404)
    const current = this.#repo.getVersionRecord(actor.workspaceId, appId, def.latest_version_number)
    if (!current || !this.#canEditStoredApp(actor, current.summary)) {
      throw new ApplicationsError('APP_FORBIDDEN', '当前账号无权回滚该应用。', 403)
    }
    if (current.summary.shareScope === 'workspace' && actor.roleCode !== 'administrator') {
      throw new ApplicationsError(
        'WORKSPACE_PUBLISH_ADMIN_ONLY',
        '回滚工作区共享应用（workspace）须由管理员（administrator）审批执行。',
        403,
      )
    }
    const target = this.#repo.getVersionRecord(actor.workspaceId, appId, input.targetVersionNumber)
    if (!target) {
      throw new ApplicationsError('APP_VERSION_NOT_FOUND', `未找到版本 v${input.targetVersionNumber}。`, 404)
    }
    const published = this.#repo.getPublishedVersionRecord(actor.workspaceId, appId)
    const validation = this.#runValidation(
      actor,
      target.manifest,
      target.sourceFiles,
      published ? { manifest: published.manifest, sourceFiles: published.sourceFiles } : null,
    )
    if (!validation.ok) {
      throw new ApplicationsError(
        'APP_VALIDATION_FAILED',
        `目标回滚版本 v${input.targetVersionNumber} 未通过静态安全与语义体检（${validation.errorCount} 项错误），已阻断回滚。`,
        422,
        validation,
      )
    }
    const compiledBundleHtml = await this.#compileSandboxBundleIfNeeded(target.manifest, target.sourceFiles, true)
      ?? target.compiledBundleHtml

    const rolled = this.#repo.rollbackToVersion({
      workspaceId: actor.workspaceId,
      appId,
      actorId: actor.actorId,
      targetVersionNumber: input.targetVersionNumber,
      reason: input.reason,
      compiledBundleHtml,
    })
    return this.getAppDetail(actor, appId, rolled.version.versionNumber)
  }

  async deleteApp(actor: ApplicationsActorContext, appId: string): Promise<{ readonly deleted: true; readonly appId: string }> {
    if (this.#builtInById.has(appId)) {
      throw new ApplicationsError('BUILTIN_READ_ONLY', '内置只读模板不可删除。', 403)
    }
    const def = this.#repo.getDefinition(actor.workspaceId, appId)
    if (!def) throw new ApplicationsError('APP_NOT_FOUND', `未找到应用 "${appId}"。`, 404)
    const current = this.#repo.getVersionRecord(actor.workspaceId, appId, def.latest_version_number)
    if (!current || !this.#canEditStoredApp(actor, current.summary)) {
      throw new ApplicationsError('APP_FORBIDDEN', '当前账号无权删除该应用。', 403)
    }
    this.#repo.softDelete(actor.workspaceId, appId)
    return { deleted: true, appId }
  }

  async pinOpenUiBlock(
    actor: ApplicationsActorContext,
    input: {
      readonly appId: string
      readonly pageId?: string | undefined
      readonly title: string
      readonly program: string
      readonly libraryVersion?: string | undefined
      readonly sources?: readonly ArtifactSource[] | undefined
      readonly sessionId?: string | undefined
      readonly callId?: string | undefined
    },
  ): Promise<AppDetailResponse> {
    const libraryVersion = input.libraryVersion ?? OPENUI_LIBRARY_VERSION
    const check = this.#readPort.validateOpenUiProgram(input.program, {
      mode: 'final',
      libraryVersion,
    })
    if (!check.ok) {
      throw new ApplicationsError(
        'OPENUI_INVALID',
        `待钉选的 OpenUI 组件未通过安全校验：${check.issues.slice(0, 2).map(i => i.message).join(' ')}`,
        422,
      )
    }

    const def = this.#repo.getDefinition(actor.workspaceId, input.appId)
    if (!def) {
      throw new ApplicationsError('APP_NOT_FOUND', `未找到目标个人应用 "${input.appId}"（内置模板请先 Fork）。`, 404)
    }
    const latest = this.#repo.getVersionRecord(actor.workspaceId, input.appId, def.latest_version_number)
    if (!latest || !this.#canEditStoredApp(actor, latest.summary)) {
      throw new ApplicationsError('APP_FORBIDDEN', '当前账号无权向该应用钉选 OpenUI 区块。', 403)
    }

    const newBlock = {
      id: `pinned-${randomUUID().slice(0, 8)}`,
      type: 'openui' as const,
      title: input.title,
      program: input.program,
      libraryVersion,
      sources: [...(input.sources ?? [])],
      ...(input.sessionId ? { pinnedFromSessionId: input.sessionId } : {}),
      ...(input.callId ? { pinnedFromCallId: input.callId } : {}),
    }

    const pages = latest.manifest.pages.map(p => ({ ...p, blocks: [...p.blocks] }))
    const targetPage = input.pageId ? pages.find(p => p.id === input.pageId) : pages[0]
    if (targetPage && targetPage.blocks.length < APP_BUDGETS.maxBlocksPerPage) {
      targetPage.blocks.push(newBlock)
    } else {
      if (pages.length >= APP_BUDGETS.maxPages) {
        throw new ApplicationsError(
          'APP_BUDGET_EXCEEDED',
          `目标应用已达最大页面数上限（${APP_BUDGETS.maxPages} 页）且目标页已达最大区块数上限（${APP_BUDGETS.maxBlocksPerPage} 个），请先精简或新建个人应用。`,
          400,
        )
      }
      const nextPageId = pages.some(p => p.id === 'pinned-openui')
        ? `pinned-openui-${randomUUID().slice(0, 6)}`
        : 'pinned-openui'
      pages.push({
        id: nextPageId,
        title: '钉选的动态视图',
        icon: 'sparkles',
        blocks: [newBlock],
      })
    }

    const nextManifest: AppManifest = {
      ...latest.manifest,
      pages,
    }
    const saved = this.#repo.saveNewDraftVersion({
      workspaceId: actor.workspaceId,
      appId: input.appId,
      actorId: actor.actorId,
      manifest: nextManifest,
      sourceFiles: latest.sourceFiles,
      compiledBundleHtml: latest.compiledBundleHtml,
      changeSummary: `从聊天钉选 OpenUI 交互视图「${input.title}」`,
      authoredByKind: 'human',
    })

    // Auto-publish personal apps that were already published so pinned view shows immediately
    if (latest.summary.publishedVersionNumber > 0 && latest.summary.shareScope === 'personal') {
      this.#repo.publishVersion({
        workspaceId: actor.workspaceId,
        appId: input.appId,
        versionNumber: saved.version.versionNumber,
        shareScope: 'personal',
      })
    }

    return this.getAppDetail(actor, input.appId, saved.version.versionNumber)
  }

  async runBatchQueries(
    actor: ApplicationsActorContext,
    input: {
      readonly queries: readonly AnalyticalQueryDefinition[]
      readonly includeProfile?: boolean | undefined
      readonly appId?: string | undefined
    },
  ): Promise<AnalyticalBatchQueryResponse> {
    let canRecordAppTelemetry = false
    let appCapabilities: AppPlatformCapabilities | undefined
    if (input.appId) {
      const resolved = this.#resolveReadableAppManifest(actor, input.appId)
      appCapabilities = resolved.capabilities
      canRecordAppTelemetry = true
      if (!appCapabilities.analytics.enabled) {
        throw new ApplicationsError(
          'APP_CAPABILITY_DENIED',
          `应用 "${input.appId}" 未声明 capabilities.analytics.enabled 权限。`,
          403,
        )
      }
      if (appCapabilities.analytics.allowedDatasetKeys.length > 0) {
        const allowedSet = new Set(appCapabilities.analytics.allowedDatasetKeys)
        for (const q of input.queries) {
          const dsKey = resolveAnalyticalQueryDatasetKey(q)
          if (!allowedSet.has(dsKey)) {
            throw new ApplicationsError(
              'APP_CAPABILITY_DENIED',
              `数据集 "${dsKey}" 不在应用 "${input.appId}" 的 allowedDatasetKeys 白名单内。`,
              403,
            )
          }
        }
      }
    }
    try {
      const response = this.#analytics !== undefined
        ? await this.#analytics.executeBatch(actor, {
            queries: input.queries,
            includeProfile: input.includeProfile ?? false,
          })
        : await this.#fallbackEngine!.executeBatch(actor, input.queries, input.includeProfile ?? false)
      if (appCapabilities?.analytics.requireObservedOnly) {
        for (const res of Object.values(response.results)) {
          if (res.lineage.nature !== 'observed') {
            throw new ApplicationsError(
              'OBSERVED_ONLY_REQUIRED',
              `应用 "${input.appId}" 仅允许真实观测数据，查询 "${res.queryId}" 命中非观测数据集（${res.lineage.nature ?? 'unknown'}）。`,
              403,
            )
          }
        }
      }
      if (input.appId && canRecordAppTelemetry) {
        this.#repo.recordTelemetry(actor.workspaceId, input.appId, {
          eventKind: 'query_ok',
          durationMs: response.totalDurationMs,
        })
      }
      return response
    } catch (error) {
      if (input.appId && canRecordAppTelemetry) {
        this.#repo.recordTelemetry(actor.workspaceId, input.appId, {
          eventKind: 'query_error',
          errorCode: error instanceof ApplicationsError || error instanceof SemanticCompileError || error instanceof AnalyticsError
            ? error.code
            : 'QUERY_FAILED',
        })
      }
      if (error instanceof ApplicationsError) {
        throw error
      }
      if (error instanceof SemanticCompileError) {
        throw new ApplicationsError(error.code, error.message, 400)
      }
      if (error instanceof AnalyticsError) {
        const mappedStatus: 400 | 403 | 404 | 409 | 422 =
          error.status === 403 || error.status === 404 || error.status === 409 || error.status === 422
            ? error.status
            : 400
        throw new ApplicationsError(error.code, error.message, mappedStatus, error.details)
      }
      throw error
    }
  }

  async listModels(actor: ApplicationsActorContext): Promise<readonly AnalyticalModelDescriptor[]> {
    if (this.#analytics !== undefined) {
      return this.#analytics.listModels(actor)
    }
    return this.#fallbackEngine!.listModels(actor)
  }

  listPlaybooks(): readonly ClinicalPlaybookSummary[] {
    return this.#readPort.listPlaybooks()
  }

  async recordTelemetry(
    actor: ApplicationsActorContext,
    appId: string,
    input: AppTelemetryEventRequest,
  ): Promise<AppTelemetrySummary> {
    this.#assertCanReadApp(actor, appId)
    this.#repo.recordTelemetry(actor.workspaceId, appId, {
      versionNumber: input.versionNumber,
      eventKind: input.eventKind,
      durationMs: input.durationMs,
      errorCode: input.errorCode,
    })
    return this.#repo.getTelemetrySummary(actor.workspaceId, appId)
  }

  async exportAppPackage(
    actor: ApplicationsActorContext,
    appId: string,
    versionNumber?: number,
  ): Promise<AppPackagePayload> {
    const detail = await this.getAppDetail(actor, appId, versionNumber)
    const envelope: SignedAppPackageEnvelope = {
      schemaVersion: APP_PACKAGE_SCHEMA_VERSION,
      packKind: 'app-package',
      packId: detail.manifest.slug,
      version: `1.0.${detail.activeVersion.versionNumber}`,
      containsClinicalRowData: false,
      containsCaseTruth: false,
      manifest: detail.manifest,
      sourceFiles: detail.sourceFiles,
      provenance: {
        exportedFromWorkspaceId: actor.workspaceId,
        sourceAppId: detail.app.appId,
        sourceVersionNumber: detail.activeVersion.versionNumber,
        runtimeMode: detail.manifest.runtimeMode,
      },
    }
    const sha256 = computePackageSha256(envelope)
    this.#repo.recordTelemetry(actor.workspaceId, appId, {
      versionNumber: detail.activeVersion.versionNumber,
      eventKind: 'export_package',
    })
    return appPackagePayloadSchema.parse({
      ...envelope,
      exportedAt: new Date().toISOString(),
      sha256,
    })
  }

  async preflightImportAppPackage(
    actor: ApplicationsActorContext,
    packageJson: unknown,
  ): Promise<AppPackageImportPreflightResponse> {
    const strippedProtectedFields: string[] = []
    if (typeof packageJson === 'object' && packageJson !== null && !Array.isArray(packageJson)) {
      const obj = packageJson as Record<string, unknown>
      for (const forbidden of ['clinicalRows', 'patients', 'caseTruth', 'credentials', 'shareScope', 'ownerActorId', 'cookies']) {
        if (forbidden in obj) strippedProtectedFields.push(forbidden)
      }
    }

    const parsed = appPackagePayloadSchema.safeParse(packageJson)
    if (!parsed.success) {
      return {
        ok: false,
        checksumValid: false,
        forcedLandingScope: 'personal',
        strippedProtectedFields,
        manifestSummary: null,
        validation: {
          ok: false,
          errorCount: parsed.error.issues.length,
          warningCount: 0,
          checkedAt: new Date().toISOString(),
          issues: parsed.error.issues.slice(0, 8).map(issue => ({
            severity: 'error' as const,
            category: 'schema' as const,
            code: 'invalid-app-package-schema',
            message: `${issue.path.join('.') || 'root'}: ${issue.message}`,
          })),
          impact: [],
          diffFromPublished: [],
          effectiveAllowedOperations: [],
        },
      }
    }

    const pkg = parsed.data
    const actualSha = computePackageSha256({
      schemaVersion: pkg.schemaVersion,
      packKind: pkg.packKind,
      packId: pkg.packId,
      version: pkg.version,
      containsClinicalRowData: pkg.containsClinicalRowData,
      containsCaseTruth: pkg.containsCaseTruth,
      manifest: pkg.manifest,
      sourceFiles: pkg.sourceFiles,
      provenance: pkg.provenance,
    })
    const checksumValid = actualSha === pkg.sha256
    const validation = this.#runValidation(actor, pkg.manifest, pkg.sourceFiles, null)
    const issues = [...validation.issues]
    if (!checksumValid) {
      issues.unshift({
        severity: 'error',
        category: 'security',
        code: 'package-sha256-mismatch',
        message: 'App Package SHA-256 校验失败，内容可能被篡改（Fail-Closed 阻断导入）。',
      })
    }
    if (strippedProtectedFields.length > 0) {
      issues.unshift({
        severity: 'error',
        category: 'security',
        code: 'package-protected-fields-present',
        message: `检测到禁止夹带的敏感或提权字段：${strippedProtectedFields.join(', ')}。`,
      })
    }

    const errorCount = issues.filter(i => i.severity === 'error').length
    return {
      ok: checksumValid && strippedProtectedFields.length === 0 && errorCount === 0,
      checksumValid,
      forcedLandingScope: 'personal',
      strippedProtectedFields,
      manifestSummary: {
        slug: pkg.manifest.slug,
        title: pkg.manifest.title,
        specialty: pkg.manifest.specialty,
        runtimeMode: pkg.manifest.runtimeMode,
        pageCount: pkg.manifest.pages.length,
        queryCount: pkg.manifest.queries.length,
        sourceFileCount: Object.keys(pkg.sourceFiles).length,
        declaredOperations: [...pkg.manifest.declaredOperations],
      },
      validation: {
        ...validation,
        ok: errorCount === 0,
        errorCount,
        issues,
      },
    }
  }

  async confirmImportAppPackage(
    actor: ApplicationsActorContext,
    input: { readonly packageJson: unknown; readonly titleOverride?: string | undefined },
  ): Promise<AppDetailResponse> {
    const preflight = await this.preflightImportAppPackage(actor, input.packageJson)
    if (!preflight.ok) {
      throw new ApplicationsError(
        'APP_PACKAGE_IMPORT_BLOCKED',
        `App Package 预检未通过（Fail-Closed 阻断导入）：${preflight.validation.issues.filter(i => i.severity === 'error').slice(0, 2).map(i => i.message).join(' ')}`,
        422,
        preflight,
      )
    }
    const pkg = appPackagePayloadSchema.parse(input.packageJson)
    const title = input.titleOverride?.trim() || `${pkg.manifest.title}（导入草稿）`
    const rawSlug = pkg.manifest.slug
    const uniqueSlug = this.#repo.findBySlug(actor.workspaceId, rawSlug)
      ? `${rawSlug.slice(0, 48)}-${randomUUID().slice(0, 6)}`
      : rawSlug

    const importedManifest: AppManifest = {
      ...pkg.manifest,
      slug: uniqueSlug,
      title,
    }

    const compiledBundleHtml = Object.keys(pkg.sourceFiles).length > 0
      ? await this.#compileSandboxBundleIfNeeded(importedManifest, pkg.sourceFiles, false)
      : null

    const appId = `app-${randomUUID().slice(0, 12)}`
    // Always lands strictly as unpublished personal draft (zero privilege escalation!)
    this.#repo.createApp({
      appId,
      workspaceId: actor.workspaceId,
      ownerActorId: actor.actorId,
      shareScope: 'personal',
      forkedFromAppId: pkg.provenance.sourceAppId,
      manifest: importedManifest,
      sourceFiles: pkg.sourceFiles,
      compiledBundleHtml,
      changeSummary: `从 clinmesh.app-package.v1 (${pkg.packId}@${pkg.version}) 安全导入为个人草稿`,
      authoredByKind: 'human',
      publishImmediately: false,
    })

    return this.getAppDetail(actor, appId, 1)
  }

  async exportNativeSource(
    actor: ApplicationsActorContext,
    appId: string,
    versionNumber?: number,
  ): Promise<AppSourceExportResponse> {
    const detail = await this.getAppDetail(actor, appId, versionNumber)
    const files: Record<string, string> = {
      'manifest.json': JSON.stringify(detail.manifest, null, 2),
      'README.md': [
        `# ${detail.manifest.title}`,
        '',
        `> Exported from ClinMesh Application Platform (\`${detail.app.appId}\` v${detail.activeVersion.versionNumber}) for Host-Native React 19 Graduation.`,
        '',
        `- Runtime Mode: \`${detail.manifest.runtimeMode}\``,
        `- Specialty: \`${detail.manifest.specialty}\``,
        `- Disclaimer: ${detail.manifest.clinicalDisclaimer}`,
        '',
        '## Graduation Steps',
        '1. Review all `queries/*.json` semantic definitions and `src/*.tsx` React 19 components.',
        '2. Move `src/` into a feature module under `apps/web/src/features/applications/native-apps/` and register in PR review.',
        '3. Run `pnpm verify:boundaries`, `pnpm lint:ui-consistency`, `pnpm typecheck`, and Playwright E2E before merging.',
      ].join('\n'),
    }

    for (const q of detail.manifest.queries) {
      files[`queries/${q.id}.json`] = JSON.stringify(q, null, 2)
    }
    for (const [path, code] of Object.entries(detail.sourceFiles)) {
      files[path] = code
    }
    if (Object.keys(detail.sourceFiles).length === 0) {
      files['src/App.tsx'] = [
        "import type { AppManifest } from '@clinmesh/contracts/applications'",
        "import manifestJson from '../manifest.json'",
        '',
        'export const appManifest = manifestJson as AppManifest',
        '',
        'export default function GraduatedClinicalApp() {',
        '  // Render via trusted ClinMesh HostNativeAppRenderer or replace blocks with custom React 19 UI after PR review.',
        '  return null',
        '}',
      ].join('\n')
    }

    return {
      appId: detail.app.appId,
      slug: detail.manifest.slug,
      versionNumber: detail.activeVersion.versionNumber,
      exportedAt: new Date().toISOString(),
      files,
      graduationChecklist: [
        '确认已剥离一切患者行数据、Case Truth 与个人凭证',
        '确认全部组件仅使用 @clinmesh/ui 语义 Token 与白名单 AnalyticalQuery',
        '确认所有高危临床写操作仍走 hisOperationCatalog 与人工审批链',
        '提交 PR 通过 pnpm verify:boundaries、lint:ui-consistency、typecheck 与双轴代码审查后晋升为受信原生宿主模块',
      ],
    }
  }

  async ensureSpecialtyCohortsReady(options?: { readonly allowNetworkFetch?: boolean }): Promise<readonly AnalyticalModelDescriptor[]> {
    if (this.#analytics !== undefined) {
      return this.#analytics.ensureSpecialtyCohortsReady(options)
    }
    await this.#fallbackEngine!.ensureSpecialtyCohortsReady(options)
    return this.#fallbackEngine!.listModels({
      actorId: 'system:prepare',
      workspaceId: 'workspace-demo',
      epoch: 'epoch-1',
      roleCode: 'administrator',
    })
  }

  attachResearchBridge(bridge: ApplicationsResearchReadBridge | undefined): void {
    this.#researchBridge = bridge
  }

  attachRetrievalBridge(bridge: ApplicationsRetrievalReadBridge | undefined): void {
    this.#retrievalBridge = bridge
  }

  attachComputeBridge(bridge: ApplicationsComputeReadBridge | undefined): void {
    this.#computeBridge = bridge
  }

  getPlatformAvailability(): AppPlatformAvailability {
    return {
      analytics: this.#analytics !== undefined || this.#fallbackEngine !== undefined,
      research: this.#researchBridge !== undefined,
      retrieval: this.#retrievalBridge !== undefined,
      compute: this.#computeBridge !== undefined,
    }
  }

  #resolveReadableAppManifest(
    actor: ApplicationsActorContext,
    appId: string,
    versionNumber?: number,
  ): { readonly manifest: AppManifest; readonly capabilities: AppPlatformCapabilities } {
    const builtIn = this.#builtInById.get(appId)
    if (builtIn) {
      return {
        manifest: builtIn.manifest,
        capabilities: resolveEffectiveCapabilities(builtIn.manifest),
      }
    }
    const record = this.#repo.getVersionRecord(actor.workspaceId, appId, versionNumber)
    if (!record) {
      throw new ApplicationsError('APP_NOT_FOUND', `未找到应用 "${appId}"。`, 404)
    }
    if (!this.#canReadStoredApp(actor, record.summary)) {
      throw new ApplicationsError('APP_FORBIDDEN', '当前账号无权访问该应用。', 403)
    }
    return {
      manifest: record.manifest,
      capabilities: resolveEffectiveCapabilities(record.manifest),
    }
  }

  async executePlatformAnalytics(
    actor: ApplicationsActorContext,
    appId: string,
    input: AppPlatformAnalyticsRequest,
  ): Promise<AppPlatformAnalyticsResponse> {
    const { capabilities } = this.#resolveReadableAppManifest(actor, appId, input.versionNumber)
    if (!capabilities.analytics.enabled) {
      throw new ApplicationsError(
        'APP_CAPABILITY_DENIED',
        `应用 "${appId}" 未声明 capabilities.analytics.enabled 权限。`,
        403,
      )
    }
    const analytics = this.#analytics
    if (analytics === undefined && input.operation.kind !== 'semantic') {
      throw new ApplicationsError(
        'PLATFORM_MODULE_UNAVAILABLE',
        '共享分析网关（analytics）当前未启用，无法执行 Data Catalog / Perspective / Mosaic 查询。',
        503,
      )
    }

    const op = input.operation
    const allowedSet = capabilities.analytics.allowedDatasetKeys.length > 0
      ? new Set(capabilities.analytics.allowedDatasetKeys)
      : null
    const assertDatasetAllowed = (datasetKey: string) => {
      if (allowedSet !== null && !allowedSet.has(datasetKey)) {
        throw new ApplicationsError(
          'APP_CAPABILITY_DENIED',
          `数据集 "${datasetKey}" 不在应用 "${appId}" 的 allowedDatasetKeys 白名单内。`,
          403,
        )
      }
    }

    try {
      if (op.kind === 'list-datasets') {
        const listed = await analytics!.listDatasets(actor)
        const queryLower = op.query?.toLowerCase()
        const filtered = listed.datasets.filter((ds) => {
          if (capabilities.analytics.requireObservedOnly && ds.nature !== 'observed') return false
          if (allowedSet !== null && !allowedSet.has(ds.datasetKey)) return false
          if (op.nature && ds.nature !== op.nature) return false
          if (queryLower && !`${ds.datasetKey} ${ds.title} ${ds.description ?? ''}`.toLowerCase().includes(queryLower)) {
            return false
          }
          return true
        })
        return { kind: 'list-datasets', datasets: filtered }
      }

      if (op.kind === 'inspect-dataset') {
        assertDatasetAllowed(op.datasetKey)
        const inspected = await analytics!.inspectDataset(actor, { datasetKey: op.datasetKey })
        if (capabilities.analytics.requireObservedOnly && inspected.nature !== 'observed') {
          throw new ApplicationsError(
            'OBSERVED_ONLY_REQUIRED',
            `应用 "${appId}" 要求仅使用真实观测数据（requireObservedOnly），数据集 "${op.datasetKey}" 的 nature 为 "${inspected.nature}"。`,
            403,
          )
        }
        return {
          kind: 'inspect-dataset',
          dataset: {
            datasetKey: inspected.datasetKey,
            sourceKind: inspected.kind === 'catalog-asset' ? 'catalog-asset' : 'semantic-model',
            title: inspected.title,
            description: inspected.description ?? '',
            nature: inspected.nature as 'observed' | 'simulated' | 'mixed' | 'reference',
            classification: inspected.classification as 'synthetic' | 'public-deidentified' | 'controlled-deidentified' | 'reference-licensed',
            license: inspected.license,
            attribution: inspected.attribution,
            columns: inspected.columns.map(c => ({
              name: c.name,
              type: (c.type === 'number' || c.type === 'boolean' || c.type === 'date') ? c.type : 'string',
              ...(c.label ? { label: c.label } : {}),
            })),
          },
        }
      }

      if (op.kind === 'semantic') {
        for (const q of op.queries) {
          assertDatasetAllowed(resolveAnalyticalQueryDatasetKey(q))
        }
        const batch = await this.runBatchQueries(actor, {
          queries: op.queries,
          includeProfile: op.includeProfile,
          appId,
        })
        if (capabilities.analytics.requireObservedOnly) {
          for (const res of Object.values(batch.results)) {
            if (res.lineage.nature && res.lineage.nature !== 'observed') {
              throw new ApplicationsError(
                'OBSERVED_ONLY_REQUIRED',
                `应用 "${appId}" 仅允许真实观测数据，查询 "${res.queryId}" 命中非观测数据集（${res.lineage.nature}）。`,
                403,
              )
            }
          }
        }
        return { kind: 'semantic', batch }
      }

      if (op.kind === 'perspective') {
        assertDatasetAllowed(op.datasetKey)
        const target = resolveDatasetKeyToTarget(op.datasetKey)
        const res = await analytics!.executePerspectiveVirtual(actor, {
          target,
          viewConfig: op.viewConfig,
          format: 'columnar-json',
        })
        if (capabilities.analytics.requireObservedOnly && res.response.nature !== 'observed') {
          throw new ApplicationsError(
            'OBSERVED_ONLY_REQUIRED',
            `应用 "${appId}" 要求仅使用真实观测数据，数据集 "${op.datasetKey}" 为 "${res.response.nature}"。`,
            403,
          )
        }
        return { kind: 'perspective', result: res.response }
      }

      // op.kind === 'mosaic'
      if (!capabilities.analytics.allowMosaicSql) {
        throw new ApplicationsError(
          'APP_CAPABILITY_DENIED',
          `应用 "${appId}" 未声明 capabilities.analytics.allowMosaicSql 权限（默认关闭）。`,
          403,
        )
      }
      assertDatasetAllowed(op.datasetKey)
      const validated = validateMosaicSandboxSql(op.sql)
      const target = resolveDatasetKeyToTarget(op.datasetKey)
      const res = await analytics!.executeMosaicQuery(actor, {
        target,
        sql: validated.safeSql,
        format: 'json',
        maxRows: op.maxRows,
      })
      if (capabilities.analytics.requireObservedOnly && res.response.nature !== 'observed') {
        throw new ApplicationsError(
          'OBSERVED_ONLY_REQUIRED',
          `应用 "${appId}" 要求仅使用真实观测数据，数据集 "${op.datasetKey}" 为 "${res.response.nature}"。`,
          403,
        )
      }
      return { kind: 'mosaic', result: res.response }
    } catch (error) {
      if (error instanceof ApplicationsError) throw error
      if (error instanceof AnalyticsError) {
        throw new ApplicationsError(error.code, error.message, error.status)
      }
      if (error instanceof SemanticCompileError) {
        throw new ApplicationsError(error.code, error.message, 400)
      }
      throw new ApplicationsError(
        'APP_PLATFORM_ANALYTICS_FAILED',
        error instanceof Error ? error.message : String(error),
        400,
      )
    }
  }

  async executePlatformResearch(
    actor: ApplicationsActorContext,
    appId: string,
    input: AppPlatformResearchRequest,
  ): Promise<AppPlatformResearchResponse> {
    const { capabilities } = this.#resolveReadableAppManifest(actor, appId, input.versionNumber)
    if (!capabilities.research.enabled) {
      throw new ApplicationsError(
        'APP_CAPABILITY_DENIED',
        `应用 "${appId}" 未声明 capabilities.research.enabled 权限。`,
        403,
      )
    }
    if (!RESEARCH_READ_ROLES.has(actor.roleCode)) {
      throw new ApplicationsError('RESEARCH_FORBIDDEN', `当前岗位 "${actor.roleCode}" 无权读取科研数据。`, 403)
    }
    const bridge = this.#researchBridge
    if (bridge === undefined) {
      throw new ApplicationsError('PLATFORM_MODULE_UNAVAILABLE', '科研模块（research）当前未启用。', 503)
    }

    const op = input.operation
    const scopes = new Set(capabilities.research.scopes)
    if ((op.kind === 'projects.list' || op.kind === 'projects.detail') && !scopes.has('projects')) {
      throw new ApplicationsError('APP_CAPABILITY_DENIED', `应用 "${appId}" 未声明 research.scopes 包含 "projects"。`, 403)
    }
    if (op.kind === 'bundles.summary' && !scopes.has('bundles') && !scopes.has('projects')) {
      throw new ApplicationsError('APP_CAPABILITY_DENIED', `应用 "${appId}" 未声明 research.scopes 包含 "bundles"。`, 403)
    }
    if (op.kind === 'evidence.list' && !scopes.has('evidence')) {
      throw new ApplicationsError('APP_CAPABILITY_DENIED', `应用 "${appId}" 未声明 research.scopes 包含 "evidence"。`, 403)
    }
    if ((op.kind === 'wiki.list' || op.kind === 'wiki.get') && !scopes.has('wiki')) {
      throw new ApplicationsError('APP_CAPABILITY_DENIED', `应用 "${appId}" 未声明 research.scopes 包含 "wiki"。`, 403)
    }
    if ((op.kind === 'radar.feed' || op.kind === 'radar.digests') && !scopes.has('radar')) {
      throw new ApplicationsError('APP_CAPABILITY_DENIED', `应用 "${appId}" 未声明 research.scopes 包含 "radar"。`, 403)
    }

    const allowedProjects = capabilities.research.allowedProjectIds.length > 0
      ? new Set(capabilities.research.allowedProjectIds)
      : null

    let data: unknown
    if (op.kind === 'projects.list') {
      const projects = await bridge.listProjects(actor)
      data = allowedProjects
        ? projects.filter(p => allowedProjects.has(String((p as { id?: string }).id ?? '')))
        : projects
    } else if (op.kind === 'projects.detail') {
      if (allowedProjects && !allowedProjects.has(op.projectId)) {
        throw new ApplicationsError('APP_CAPABILITY_DENIED', `科研项目 "${op.projectId}" 不在应用白名单内。`, 403)
      }
      const detail = await bridge.getProjectDetail(actor, op.projectId) as {
        project?: unknown
        experiments?: Array<Record<string, unknown>>
        models?: unknown
      }
      // Trim large analysis scripts from sandbox app responses
      data = {
        ...detail,
        ...(Array.isArray(detail?.experiments)
          ? {
              experiments: detail.experiments.map(exp => {
                const { analysisScript, ...rest } = exp
                return {
                  ...rest,
                  analysisScriptChars: typeof analysisScript === 'string' ? analysisScript.length : 0,
                }
              }),
            }
          : {}),
      }
    } else if (op.kind === 'bundles.summary') {
      const bundle = await bridge.getExperimentBundle(actor, op.experimentId)
      if (allowedProjects !== null) {
        const rec = (bundle && typeof bundle === 'object' ? bundle : {}) as {
          manifest?: { projectId?: unknown }
          projectId?: unknown
          experiment?: { projectId?: unknown }
        }
        const projectIdCandidate =
          typeof rec.manifest?.projectId === 'string'
            ? rec.manifest.projectId
            : typeof rec.projectId === 'string'
              ? rec.projectId
              : typeof rec.experiment?.projectId === 'string'
                ? rec.experiment.projectId
                : null
        if (!projectIdCandidate || !allowedProjects.has(projectIdCandidate)) {
          throw new ApplicationsError(
            'APP_CAPABILITY_DENIED',
            `实验复现包 "${op.experimentId}" 所属科研项目不在应用白名单内。`,
            403,
          )
        }
      }
      data = bundle
    } else if (op.kind === 'evidence.list') {
      const rows = await bridge.listEvidence(actor, {
        ...(op.paperId ? { paperId: op.paperId } : {}),
        ...(op.reviewStatus ? { reviewStatus: op.reviewStatus } : {}),
        ...(op.query ? { query: op.query } : {}),
      })
      data = rows.slice(0, op.limit)
    } else if (op.kind === 'wiki.list') {
      const res = await bridge.listWikiPages(actor, op.query)
      data = {
        pages: res.pages.slice(0, op.limit),
        ...(res.hits ? { hits: res.hits.slice(0, op.limit) } : {}),
      }
    } else if (op.kind === 'wiki.get') {
      data = await bridge.getWikiPage(actor, op.slug)
    } else if (op.kind === 'radar.feed') {
      if (!bridge.listRadarFeed) {
        throw new ApplicationsError('PLATFORM_MODULE_UNAVAILABLE', '前沿雷达推送服务未启用。', 503)
      }
      data = await bridge.listRadarFeed(actor, { status: op.status, limit: op.limit })
    } else {
      if (!bridge.listRadarDigests) {
        throw new ApplicationsError('PLATFORM_MODULE_UNAVAILABLE', '前沿简报服务未启用。', 503)
      }
      const digests = await bridge.listRadarDigests(actor)
      data = digests.slice(0, op.limit)
    }

    return {
      kind: op.kind,
      clinicalFirewallNotice: 'exploratory-research-only',
      data,
    }
  }

  async executePlatformRetrieval(
    actor: ApplicationsActorContext,
    appId: string,
    input: AppPlatformRetrievalRequest,
  ): Promise<AppPlatformRetrievalResponse> {
    const { capabilities } = this.#resolveReadableAppManifest(actor, appId, input.versionNumber)
    if (!capabilities.retrieval.enabled) {
      throw new ApplicationsError(
        'APP_CAPABILITY_DENIED',
        `应用 "${appId}" 未声明 capabilities.retrieval.enabled 权限。`,
        403,
      )
    }
    const bridge = this.#retrievalBridge
    if (bridge === undefined) {
      throw new ApplicationsError('PLATFORM_MODULE_UNAVAILABLE', '医学检索模块（retrieval）当前未启用。', 503)
    }

    const op = input.operation
    if (op.kind === 'get-section') {
      const section = bridge.getItemSection(actor, op.itemId, op.locator)
      if (!section) {
        throw new ApplicationsError('RETRIEVAL_ITEM_NOT_FOUND', `未找到文献条目 "${op.itemId}"。`, 404)
      }
      return { kind: 'get-section', data: section }
    }

    if (!capabilities.retrieval.allowedModes.includes(op.mode)) {
      throw new ApplicationsError(
        'APP_CAPABILITY_DENIED',
        `应用 "${appId}" 仅允许检索模式 [${capabilities.retrieval.allowedModes.join(', ')}]，不允许 "${op.mode}"。`,
        403,
      )
    }
    const sanitizedQuery = sanitizeRetrievalQueryForPhi(op.query)
    if (sanitizedQuery.length === 0) {
      throw new ApplicationsError('INVALID_RETRIEVAL_QUERY', '去标识化清洗后检索词为空，请输入有效的医学或疾病关键词。', 400)
    }
    // Enforce allowedProviders and allowExternalProviders fail-closed before calling RetrievalEngine
    const allowedProvidersSet = capabilities.retrieval.allowedProviders.length > 0
      ? new Set<string>(capabilities.retrieval.allowedProviders)
      : null
    if (op.providers && op.providers.length > 0) {
      if (allowedProvidersSet !== null) {
        for (const provider of op.providers) {
          if (!allowedProvidersSet.has(provider)) {
            throw new ApplicationsError(
              'APP_CAPABILITY_DENIED',
              `检索源 "${provider}" 不在应用 "${appId}" 的 allowedProviders 白名单内。`,
              403,
            )
          }
        }
      }
      if (!capabilities.retrieval.allowExternalProviders) {
        for (const provider of op.providers) {
          if (!LOCAL_ONLY_RETRIEVAL_PROVIDER_SET.has(provider)) {
            throw new ApplicationsError(
              'APP_CAPABILITY_DENIED',
              `应用 "${appId}" 未开启 allowExternalProviders，禁止调用外部检索源 "${provider}"。`,
              403,
            )
          }
        }
      }
    }

    let effectiveProviders: RetrievalProviderId[] | undefined =
      op.providers && op.providers.length > 0
        ? [...op.providers]
        : capabilities.retrieval.allowedProviders.length > 0
          ? [...capabilities.retrieval.allowedProviders]
          : undefined

    if (!capabilities.retrieval.allowExternalProviders) {
      const localBase = effectiveProviders ?? [...LOCAL_ONLY_RETRIEVAL_PROVIDERS]
      effectiveProviders = localBase.filter(p => LOCAL_ONLY_RETRIEVAL_PROVIDER_SET.has(p))
      if (effectiveProviders.length === 0) {
        throw new ApplicationsError(
          'APP_CAPABILITY_DENIED',
          `应用 "${appId}" 未开启 allowExternalProviders 且无可用本地检索源。`,
          403,
        )
      }
    }

    const effectiveMode = !capabilities.retrieval.allowExternalProviders && op.mode !== 'fast'
      ? 'fast'
      : op.mode
    const result = await bridge.search(actor, {
      query: sanitizedQuery,
      mode: effectiveMode,
      scenario: op.scenario,
      ...(effectiveProviders ? { providers: effectiveProviders } : {}),
      ...(op.kinds ? { kinds: op.kinds } : {}),
      limit: op.limit,
    })
    return {
      kind: 'search',
      sanitizedQuery,
      data: result,
    }
  }

  async executePlatformCompute(
    actor: ApplicationsActorContext,
    appId: string,
    input: AppPlatformComputeRequest,
  ): Promise<AppPlatformComputeResponse> {
    const { capabilities } = this.#resolveReadableAppManifest(actor, appId, input.versionNumber)
    if (!capabilities.compute.enabled) {
      throw new ApplicationsError(
        'APP_CAPABILITY_DENIED',
        `应用 "${appId}" 未声明 capabilities.compute.enabled 权限。`,
        403,
      )
    }
    if (!AUTHORIZED_COMPUTE_ROLES.has(actor.roleCode)) {
      throw new ApplicationsError('COMPUTE_FORBIDDEN', `当前岗位 "${actor.roleCode}" 无权读取计算作业状态。`, 403)
    }
    const bridge = this.#computeBridge
    if (bridge === undefined) {
      throw new ApplicationsError('PLATFORM_MODULE_UNAVAILABLE', '计算引擎模块（compute）当前未启用。', 503)
    }

    const op = input.operation
    const computeScopes = new Set(capabilities.compute.scopes)
    if ((op.kind === 'jobs.list' || op.kind === 'jobs.detail') && !computeScopes.has('jobs')) {
      throw new ApplicationsError('APP_CAPABILITY_DENIED', `应用 "${appId}" 未声明 compute.scopes 包含 "jobs"。`, 403)
    }
    if (op.kind === 'jobs.list') {
      const res = bridge.listJobs(actor, {
        ...(op.status ? { status: op.status } : {}),
        ...(op.kindFilter ? { kind: op.kindFilter } : {}),
        ...(op.providerKind ? { providerKind: op.providerKind } : {}),
        limit: op.limit,
      })
      return { kind: 'jobs.list', data: redactComputePaths(res) }
    }
    if (op.kind === 'jobs.detail') {
      const res = bridge.getJob(actor, op.jobId)
      return { kind: 'jobs.detail', data: redactComputePaths(res) }
    }
    if (!computeScopes.has('logs')) {
      throw new ApplicationsError('APP_CAPABILITY_DENIED', `应用 "${appId}" 未声明 compute.scopes 包含 "logs"。`, 403)
    }
    const stream = op.stream === 'stdout' || op.stream === 'stderr' ? op.stream : undefined
    const logs = await bridge.getJobLogs(actor, op.jobId, {
      cursor: op.cursor,
      limit: op.limit,
      ...(stream ? { stream } : {}),
    })
    return { kind: 'jobs.logs', data: redactComputePaths(logs) }
  }

  async close(): Promise<void> {
    if (this.#fallbackEngine !== undefined) {
      await this.#fallbackEngine.close()
    }
  }
}
