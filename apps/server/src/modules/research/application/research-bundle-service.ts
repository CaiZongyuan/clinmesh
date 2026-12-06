import { createHash } from 'node:crypto'
import {
  clinMeshAssetManifestSchema,
  type DataClassification,
} from '@clinmesh/contracts/data-foundation'
import { buildDefaultDataUsagePolicy, type DataNature } from '@clinmesh/contracts/data-policy'
import { RESEARCH_CLINICAL_FIREWALL_NOTICE } from '@clinmesh/contracts/research'
import {
  experimentOutputPayloadSchema,
  RESEARCH_APP_DRAFT_HANDOFF_SCHEMA_VERSION,
  RESEARCH_BUNDLE_SCHEMA_VERSION,
  RESEARCH_OPEN_ARTIFACT_HANDOFF_SCHEMA_VERSION,
  researchAppDraftHandoffResponseSchema,
  researchBundleArchiveResponseSchema,
  researchBundleManifestSchema,
  researchOpenArtifactHandoffResponseSchema,
  type ExperimentOutputPayload,
  type IndependentVerificationReport,
  type LockedDatasetEntry,
  type ResearchAppDraftHandoffResponse,
  type ResearchBundleArchiveResponse,
  type ResearchBundleFileEntry,
  type ResearchBundleManifest,
  type ResearchExperiment,
  type ResearchOpenArtifactHandoffResponse,
  type ResearchProject,
} from '@clinmesh/contracts/research-studio'
import { z } from 'zod'
import type { DataGovernancePort } from '../../data-governance/ports.ts'
import { ResearchError } from '../domain/errors.ts'
import {
  canonicalJsonStringify,
  type LockedDatasetPolicyContext,
} from '../domain/independent-verifier.ts'
import type { ResearchActorContext } from '../ports.ts'

export interface ResearchBundleServiceOptions {
  readonly dataGovernance?: DataGovernancePort | undefined
  readonly assertBundleSlotAvailable?: (
    bundleAssetId: string,
    bundleVersion: string,
    workspaceId: string,
    bundleSha256: string,
  ) => void
}

export interface ExpectedBundleArchiveIdentity {
  readonly workspaceId: string
  readonly experimentId: string
  readonly bundleSha256: string
}

const openUiReportObjectSchema = z.record(z.string(), z.unknown())

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function sanitizeSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return cleaned.length > 0 ? cleaned : fallback
}

export function computeCanonicalBundleSha256(input: {
  readonly bundleAssetId: string
  readonly bundleVersion: string
  readonly reproducibilityHash: string
  readonly files: readonly { readonly path: string; readonly sha256: string }[]
}): string {
  return createHash('sha256')
    .update(
      canonicalJsonStringify({
        bundleAssetId: input.bundleAssetId,
        bundleVersion: input.bundleVersion,
        reproducibilityHash: input.reproducibilityHash,
        files: input.files.map(f => ({ path: f.path, sha256: f.sha256 })),
      }),
      'utf8',
    )
    .digest('hex')
}

export function deriveBundleClassificationAndNature(
  datasetLock: readonly LockedDatasetEntry[],
  policyContexts?: readonly LockedDatasetPolicyContext[],
): {
  readonly classification: DataClassification
  readonly nature: DataNature
  readonly redistribution: boolean
} {
  let classification: DataClassification
  if (datasetLock.some(d => d.classification === 'controlled-deidentified')) {
    classification = 'controlled-deidentified'
  } else if (datasetLock.some(d => d.classification === 'public-deidentified')) {
    classification = 'public-deidentified'
  } else if (datasetLock.some(d => d.classification === 'reference-licensed')) {
    classification = 'reference-licensed'
  } else {
    classification = 'synthetic'
  }

  const hasMixed = datasetLock.some(d => d.nature === 'mixed')
  const hasObserved = datasetLock.some(d => d.nature === 'observed')
  const hasSimulated = datasetLock.some(d => d.nature === 'simulated')
  const hasReference = datasetLock.some(d => d.nature === 'reference')

  let nature: DataNature
  if (hasMixed || (hasObserved && hasSimulated)) {
    nature = 'mixed'
  } else if (hasObserved) {
    nature = 'observed'
  } else if (hasSimulated) {
    nature = 'simulated'
  } else if (hasReference) {
    nature = 'reference'
  } else {
    nature = 'simulated'
  }

  const classificationForbidsRedistribution = datasetLock.some(
    d => d.classification === 'controlled-deidentified' || d.classification === 'reference-licensed',
  )
  const policyForbidsRedistribution = (policyContexts ?? []).some(
    ctx =>
      ctx.licenseRedistribution === false
      || (ctx.usagePolicy?.redistribution !== undefined && ctx.usagePolicy.redistribution !== 'allow'),
  )
  const redistribution = !classificationForbidsRedistribution && !policyForbidsRedistribution

  return { classification, nature, redistribution }
}

function parseVerifiedArchiveOutputs(archive: ResearchBundleArchiveResponse): ExperimentOutputPayload {
  const rawMetricsText = archive.files['outputs/metrics.json']
  if (rawMetricsText === undefined) {
    throw new ResearchError(
      'BUNDLE_CORRUPTED',
      '复现包缺失已校验的 outputs/metrics.json 文件，无法生成成果转译载荷。',
      503,
    )
  }
  try {
    const parsed: unknown = JSON.parse(rawMetricsText)
    return experimentOutputPayloadSchema.parse(parsed)
  } catch {
    throw new ResearchError(
      'BUNDLE_CORRUPTED',
      '复现包 outputs/metrics.json 内容损坏或不符合结构化指标契约。',
      503,
    )
  }
}

function buildOpenUiReportPayload(
  project: ResearchProject,
  experiment: ResearchExperiment,
  outputs: ExperimentOutputPayload,
  verification: IndependentVerificationReport,
): Record<string, unknown> {
  return {
    schemaVersion: 'clinmesh.research-openui-report.v1',
    title: `${project.title} · Exp #${experiment.experimentNumber}`,
    clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
    studyDesign: project.studyDesign,
    layer1Passed: verification.layer1Passed,
    layer2Verdict: verification.layer2Review?.verdict ?? null,
    kpis: outputs.metrics.map(m => ({
      key: m.key,
      label: m.label,
      value: m.value,
      unit: m.unit ?? null,
      weighted: m.weighted ?? false,
      ci: m.ciLower !== undefined && m.ciUpper !== undefined ? [m.ciLower, m.ciUpper] : null,
    })),
    chart: {
      kind: 'bar',
      title: 'Subgroup Estimates',
      xField: 'group',
      yField: 'estimate',
      data: outputs.subgroups,
    },
    table: {
      columns: ['group', 'n', 'weightedN', 'estimate', 'se', 'ciLower', 'ciUpper', 'unit'],
      rows: outputs.subgroups,
    },
  }
}

/**
 * Packages and publishes cross-Epoch immutable `Research Bundle` assets
 * (`packKind: 'research-bundle'`) into Zone 2 `BlobStore` and `DataCatalogStore`.
 *
 * HARD SECURITY INVARIANT: Publishing is strictly blocked (`422 VERIFICATION_FAILED`,
 * ZERO BlobStore/Catalog writes) unless Layer 1 Independent Verifier passed!
 */
export class ResearchBundleService {
  readonly #dataGovernance: DataGovernancePort | undefined
  readonly #assertBundleSlotAvailable: ResearchBundleServiceOptions['assertBundleSlotAvailable']

  constructor(options: ResearchBundleServiceOptions) {
    this.#dataGovernance = options.dataGovernance
    this.#assertBundleSlotAvailable = options.assertBundleSlotAvailable
  }

  async publishBundle(input: {
    readonly actor: ResearchActorContext
    readonly project: ResearchProject
    readonly experiment: ResearchExperiment
    readonly datasetLock: readonly LockedDatasetEntry[]
    readonly policyContexts?: readonly LockedDatasetPolicyContext[] | undefined
    readonly outputs: ExperimentOutputPayload
    readonly verification: IndependentVerificationReport
    readonly reproducibilityHash: string
    readonly bundleVersion?: string | undefined
  }): Promise<{
    readonly manifest: ResearchBundleManifest
    readonly manifestBlobKey: string
    readonly bundleSha256: string
  }> {
    const {
      actor,
      project,
      experiment,
      datasetLock,
      policyContexts,
      outputs,
      verification,
      reproducibilityHash,
    } = input

    // HARD GATE: NEVER touch BlobStore or DataCatalog if Layer 1 failed!
    if (!verification.layer1Passed || !verification.overallPassed) {
      throw new ResearchError(
        'VERIFICATION_FAILED',
        'Independent Verifier Layer 1 确定性硬门禁未通过，已阻断 Research Bundle 打包与发布（零 BlobStore/Catalog 写入）。',
        422,
        {
          verification,
          failedGates: verification.layer1Checks
            .filter(c => c.status === 'fail')
            .map(c => ({ code: c.code, message: c.message })),
        },
      )
    }

    if (!this.#dataGovernance) {
      throw new ResearchError(
        'DATA_GOVERNANCE_UNAVAILABLE',
        'Data Governance BlobStore / Catalog 端口未挂载，无法发布不可变 Research Bundle。',
        503,
      )
    }

    const createdAt = new Date().toISOString()
    const bundleAssetId = `rbundle-${sanitizeSegment(project.id, 'project')}-exp${experiment.experimentNumber}`
    const bundleVersion = input.bundleVersion ?? `1.0.${experiment.experimentNumber}`

    const studyJsonContent = `${canonicalJsonStringify({
      schemaVersion: 'clinmesh.research-study.v1',
      projectId: project.id,
      workspaceId: actor.workspaceId,
      title: project.title,
      description: project.description,
      studyDesign: project.studyDesign,
      protocol: project.protocol,
      feasibility: project.feasibility,
      clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
    })}\n`

    const datasetLockContent = `${canonicalJsonStringify({
      schemaVersion: 'clinmesh.research-dataset-lock.v1',
      datasets: datasetLock,
    })}\n`

    const analysisPyContent = experiment.analysisScript.endsWith('\n')
      ? experiment.analysisScript
      : `${experiment.analysisScript}\n`
    const pyprojectContent = experiment.pyprojectToml.endsWith('\n')
      ? experiment.pyprojectToml
      : `${experiment.pyprojectToml}\n`
    const uvLockContent = experiment.uvLock.endsWith('\n')
      ? experiment.uvLock
      : `${experiment.uvLock}\n`
    const metricsJsonContent = `${JSON.stringify(outputs, null, 2)}\n`
    const summaryMdContent = (outputs.summaryMarkdown.trim().length > 0
      ? outputs.summaryMarkdown
      : `# ${project.title} (Experiment #${experiment.experimentNumber})\n\nReproducibility SHA-256: \`${reproducibilityHash}\`\n`)
    const openUiReportContent = `${JSON.stringify(
      buildOpenUiReportPayload(project, experiment, outputs, verification),
      null,
      2,
    )}\n`
    const verificationJsonContent = `${JSON.stringify(verification, null, 2)}\n`

    const canonicalFiles: readonly {
      readonly path: string
      readonly content: string
      readonly mediaType: string
    }[] = [
      { path: 'study.json', content: studyJsonContent, mediaType: 'application/json' },
      { path: 'dataset.lock.json', content: datasetLockContent, mediaType: 'application/json' },
      { path: 'analysis.py', content: analysisPyContent, mediaType: 'text/x-python' },
      { path: 'pyproject.toml', content: pyprojectContent, mediaType: 'application/toml' },
      { path: 'uv.lock', content: uvLockContent, mediaType: 'application/toml' },
      { path: 'outputs/metrics.json', content: metricsJsonContent, mediaType: 'application/json' },
      { path: 'outputs/summary.md', content: summaryMdContent, mediaType: 'text/markdown' },
      { path: 'outputs/openui-report.json', content: openUiReportContent, mediaType: 'application/json' },
      { path: 'verification.json', content: verificationJsonContent, mediaType: 'application/json' },
    ]

    const encoder = new TextEncoder()
    const fileDigests = canonicalFiles.map((file) => {
      const bytes = encoder.encode(file.content)
      return {
        path: file.path,
        mediaType: file.mediaType,
        bytes,
        sha256: sha256Hex(bytes),
        byteLength: bytes.byteLength,
      }
    })

    // Deterministic content hash over all 9 payload file digests + reproducibilityHash
    const bundleSha256 = computeCanonicalBundleSha256({
      bundleAssetId,
      bundleVersion,
      reproducibilityHash,
      files: fileDigests,
    })

    // 409 Immutability conflict guard (Catalog + Repository)
    const existingCatalogAsset = this.#dataGovernance.catalog.getAsset(bundleAssetId, bundleVersion)
    if (existingCatalogAsset !== undefined) {
      const existingSourceId = existingCatalogAsset.manifest.source.sourceId
      const existingHash = existingCatalogAsset.manifest.lineage?.snapshotId
      const sameWorkspace = existingSourceId.startsWith(`${actor.workspaceId}:`)
      if (!sameWorkspace || existingHash !== bundleSha256) {
        throw new ResearchError(
          'BUNDLE_IMMUTABILITY_CONFLICT',
          `Research Bundle ${bundleAssetId}@${bundleVersion} 已存在且内容哈希不一致，禁止覆盖不可变科研复现包。`,
          409,
          { bundleAssetId, bundleVersion },
        )
      }
    }
    this.#assertBundleSlotAvailable?.(bundleAssetId, bundleVersion, actor.workspaceId, bundleSha256)

    const safeWorkspace = sanitizeSegment(actor.workspaceId, 'workspace')
    const blobPrefix = `research-bundles/${safeWorkspace}/${bundleAssetId}/${bundleVersion}/${bundleSha256.slice(0, 16)}`
    const payloadEntries: ResearchBundleFileEntry[] = []
    const writtenBlobKeys: string[] = []

    try {
      for (const file of fileDigests) {
        const blobKey = `${blobPrefix}/${file.path}`
        const meta = await this.#dataGovernance.blobStore.put(
          blobKey,
          file.bytes,
          {
            contentType: file.mediaType,
            expectedSha256: file.sha256,
          },
        )
        writtenBlobKeys.push(blobKey)
        payloadEntries.push({
          path: file.path,
          sha256: meta.sha256,
          byteLength: meta.byteLength,
          mediaType: file.mediaType,
        })
      }

      const manifest = researchBundleManifestSchema.parse({
        schemaVersion: RESEARCH_BUNDLE_SCHEMA_VERSION,
        bundleAssetId,
        bundleVersion,
        packKind: 'research-bundle',
        workspaceId: actor.workspaceId,
        projectId: project.id,
        experimentId: experiment.id,
        experimentNumber: experiment.experimentNumber,
        title: `${project.title} · Exp #${experiment.experimentNumber}`,
        studyDesign: project.studyDesign,
        reproducibilityHash,
        bundleSha256,
        datasetLock: [...datasetLock],
        files: payloadEntries,
        layer1Passed: true,
        clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
        createdBy: actor.actorId,
        createdAt,
      })

      const manifestBlobKey = `${blobPrefix}/manifest.json`
      const manifestBytes = encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`)
      const manifestMeta = await this.#dataGovernance.blobStore.put(manifestBlobKey, manifestBytes, {
        contentType: 'application/json',
      })
      writtenBlobKeys.push(manifestBlobKey)

      const { classification, nature, redistribution } = deriveBundleClassificationAndNature(
        datasetLock,
        policyContexts,
      )
      const usagePolicy = buildDefaultDataUsagePolicy({
        classification,
        nature,
        redistribution,
      })
      const needsDeidAttestation =
        classification === 'public-deidentified' || classification === 'controlled-deidentified'

      const catalogManifest = clinMeshAssetManifestSchema.parse({
        schemaVersion: 'clinmesh.asset.v1',
        id: bundleAssetId,
        version: bundleVersion,
        category: 'research',
        packKind: 'research-bundle',
        title: manifest.title,
        description: `Immutable verified clinmesh.research-bundle.v1 archive for project ${project.id} experiment #${experiment.experimentNumber} (exploratory-research-only).`,
        classification,
        origin: classification === 'synthetic' ? 'authored-synthetic' : 'open-dataset',
        nature,
        usagePolicy,
        source: {
          publisher: 'clinmesh-research-studio',
          sourceId: `${actor.workspaceId}:${project.id}:${experiment.id}`,
          retrievedAt: createdAt,
        },
        license: {
          id: redistribution ? 'CC-BY-4.0' : 'ClinMesh-Controlled-Research',
          redistribution,
        },
        ...(needsDeidAttestation
          ? {
              deidentification: {
                attestedBy: actor.actorId,
                attestedAt: createdAt,
                method: 'Aggregate-only verified research bundle derived from de-identified inputs',
                noDirectIdentifiers: true,
              },
            }
          : {}),
        storage: {
          format: RESEARCH_BUNDLE_SCHEMA_VERSION,
          uri: `blob://${manifestBlobKey}`,
          sha256: manifestMeta.sha256,
          byteLength: manifestMeta.byteLength,
        },
        lineage: {
          recipeId: project.id,
          recipeVersion: bundleVersion,
          parentAssetIds: [...new Set(datasetLock.map(d => d.assetId))],
          snapshotId: bundleSha256,
        },
        createdAt,
      })

      this.#dataGovernance.catalog.registerAsset(catalogManifest)

      return {
        manifest,
        manifestBlobKey,
        bundleSha256,
      }
    } catch (error) {
      if (writtenBlobKeys.length > 0) {
        await Promise.allSettled(
          writtenBlobKeys.map(key => this.#dataGovernance!.blobStore.delete(key)),
        )
      }
      throw error
    }
  }

  async loadBundleArchive(
    manifestBlobKey: string,
    expected?: ExpectedBundleArchiveIdentity,
  ): Promise<ResearchBundleArchiveResponse> {
    if (!this.#dataGovernance) {
      throw new ResearchError(
        'DATA_GOVERNANCE_UNAVAILABLE',
        'Data Governance BlobStore 端口未挂载，无法读取复现包。',
        503,
      )
    }

    const decoder = new TextDecoder()
    const normalizedKey = manifestBlobKey.startsWith('blob://')
      ? manifestBlobKey.slice('blob://'.length)
      : manifestBlobKey

    let manifestRawBytes: Uint8Array
    try {
      manifestRawBytes = await this.#dataGovernance.blobStore.get(normalizedKey)
    } catch {
      throw new ResearchError('BUNDLE_NOT_FOUND', '未在 BlobStore 中找到该复现包清单。', 404)
    }

    const actualManifestSha = sha256Hex(manifestRawBytes)
    const manifestText = decoder.decode(manifestRawBytes)

    let manifest: ResearchBundleManifest
    try {
      const parsed: unknown = JSON.parse(manifestText)
      manifest = researchBundleManifestSchema.parse(parsed)
    } catch {
      throw new ResearchError(
        'BUNDLE_CORRUPTED',
        '复现包清单 manifest.json 格式损坏或不符合 Schema 契约。',
        503,
      )
    }

    const catalogAsset = this.#dataGovernance.catalog.getAsset(
      manifest.bundleAssetId,
      manifest.bundleVersion,
    )
    if (
      catalogAsset?.manifest.storage.sha256 !== undefined
      && catalogAsset.manifest.storage.sha256.toLowerCase() !== actualManifestSha
    ) {
      throw new ResearchError(
        'BUNDLE_CORRUPTED',
        '复现包清单 manifest.json SHA-256 与 Data Catalog 登记摘要不一致。',
        503,
      )
    }

    if (expected !== undefined) {
      if (manifest.workspaceId !== expected.workspaceId) {
        throw new ResearchError(
          'BUNDLE_CORRUPTED',
          '复现包清单 workspaceId 与目标工作区归属不一致。',
          503,
        )
      }
      if (manifest.experimentId !== expected.experimentId) {
        throw new ResearchError(
          'BUNDLE_CORRUPTED',
          '复现包清单 experimentId 与目标实验标识不一致。',
          503,
        )
      }
      if (manifest.bundleSha256 !== expected.bundleSha256) {
        throw new ResearchError(
          'BUNDLE_CORRUPTED',
          '复现包清单 bundleSha256 与实验记录摘要不一致。',
          503,
        )
      }
    }

    const prefix = normalizedKey.endsWith('/manifest.json')
      ? normalizedKey.slice(0, -'/manifest.json'.length)
      : ''

    const files: Record<string, string> = {
      'manifest.json': manifestText,
    }
    const verifiedDigests: Array<{ readonly path: string; readonly sha256: string }> = []
    const seenPaths = new Set<string>()

    for (const entry of manifest.files) {
      if (seenPaths.has(entry.path)) {
        throw new ResearchError(
          'BUNDLE_CORRUPTED',
          `复现包清单包含重复文件路径：${entry.path}。`,
          503,
        )
      }
      seenPaths.add(entry.path)

      const fileBlobKey = prefix.length > 0 ? `${prefix}/${entry.path}` : entry.path
      let bytes: Uint8Array
      try {
        bytes = await this.#dataGovernance.blobStore.get(fileBlobKey)
      } catch {
        throw new ResearchError(
          'BUNDLE_CORRUPTED',
          `复现包缺失文件：${entry.path}。`,
          503,
        )
      }
      const actualSha = sha256Hex(bytes)
      if (actualSha !== entry.sha256 || bytes.byteLength !== entry.byteLength) {
        throw new ResearchError(
          'BUNDLE_CORRUPTED',
          `复现包文件 ${entry.path} SHA-256 或字节长度完整性校验失败。`,
          503,
        )
      }
      verifiedDigests.push({ path: entry.path, sha256: actualSha })
      files[entry.path] = decoder.decode(bytes)
    }

    const recomputedBundleSha256 = computeCanonicalBundleSha256({
      bundleAssetId: manifest.bundleAssetId,
      bundleVersion: manifest.bundleVersion,
      reproducibilityHash: manifest.reproducibilityHash,
      files: verifiedDigests,
    })

    if (
      recomputedBundleSha256 !== manifest.bundleSha256
      || (expected !== undefined && recomputedBundleSha256 !== expected.bundleSha256)
    ) {
      throw new ResearchError(
        'BUNDLE_CORRUPTED',
        '复现包归档内容重算 SHA-256 校验失败，疑似 manifest 或内容文件已被篡改。',
        503,
      )
    }

    try {
      return researchBundleArchiveResponseSchema.parse({
        manifest,
        files,
        clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
      })
    } catch {
      throw new ResearchError(
        'BUNDLE_CORRUPTED',
        '复现包归档对象不符合响应 Schema 契约。',
        503,
      )
    }
  }

  buildAppDraftHandoff(input: {
    readonly project: ResearchProject
    readonly experiment: ResearchExperiment
    readonly archive: ResearchBundleArchiveResponse
  }): ResearchAppDraftHandoffResponse {
    const { manifest } = input.archive
    const verifiedOutputs = parseVerifiedArchiveOutputs(input.archive)
    const slug = sanitizeSegment(
      `research-${input.project.protocol.studyDesign}-${input.experiment.experimentNumber}`,
      `research-app-${input.experiment.experimentNumber}`,
    )

    return researchAppDraftHandoffResponseSchema.parse({
      schemaVersion: RESEARCH_APP_DRAFT_HANDOFF_SCHEMA_VERSION,
      sourceBundleAssetId: manifest.bundleAssetId,
      sourceBundleVersion: manifest.bundleVersion,
      sourceProjectId: input.project.id,
      sourceExperimentId: input.experiment.id,
      suggestedSlug: slug,
      title: `${input.project.title}（科研转译看板草稿）`,
      description: `源自已验证 Research Bundle (${manifest.bundleAssetId}@${manifest.bundleVersion}) 的只读专病分析应用草稿；仅用于探索性展示，非临床诊疗决策规则。`,
      targetRoute: '/apps',
      readOnlyHandoff: true,
      appManifestDraft: {
        schemaVersion: 'clinmesh.app.v1',
        slug,
        title: `${input.project.title} · 科研看板`,
        runtimeMode: 'host-native',
        clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
        sourceBundleRef: `${manifest.bundleAssetId}@${manifest.bundleVersion}`,
        reproducibilityHash: manifest.reproducibilityHash,
        pages: [
          {
            id: 'overview',
            title: '研究结果总览',
            blocks: [
              {
                kind: 'kpi-grid',
                items: verifiedOutputs.metrics.slice(0, 6).map(m => ({
                  label: m.label,
                  value: m.value,
                  unit: m.unit ?? '',
                  weighted: m.weighted ?? false,
                })),
              },
              {
                kind: 'subgroup-table',
                rows: verifiedOutputs.subgroups,
              },
            ],
          },
        ],
      },
      clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
    })
  }

  buildOpenArtifactHandoff(input: {
    readonly project: ResearchProject
    readonly experiment: ResearchExperiment
    readonly archive: ResearchBundleArchiveResponse
  }): ResearchOpenArtifactHandoffResponse {
    const verifiedOutputs = parseVerifiedArchiveOutputs(input.archive)
    const metrics = verifiedOutputs.metrics
    const markdownReport = input.archive.files['outputs/summary.md']
      ?? `# ${input.project.title}\n\nReproducibility SHA-256: \`${input.archive.manifest.reproducibilityHash}\``
    const rawOpenUi = input.archive.files['outputs/openui-report.json']
    let openuiReport: Record<string, unknown>
    if (rawOpenUi !== undefined) {
      try {
        openuiReport = openUiReportObjectSchema.parse(JSON.parse(rawOpenUi))
      } catch {
        throw new ResearchError(
          'BUNDLE_CORRUPTED',
          '复现包 outputs/openui-report.json 内容损坏。',
          503,
        )
      }
    } else {
      openuiReport = { title: input.project.title, metrics }
    }

    return researchOpenArtifactHandoffResponseSchema.parse({
      schemaVersion: RESEARCH_OPEN_ARTIFACT_HANDOFF_SCHEMA_VERSION,
      sourceBundleAssetId: input.archive.manifest.bundleAssetId,
      sourceBundleVersion: input.archive.manifest.bundleVersion,
      sourceProjectId: input.project.id,
      sourceExperimentId: input.experiment.id,
      title: `${input.project.title} · 科研复现报告`,
      artifactType: 'research-report',
      readOnlyHandoff: true,
      promptSummary: `基于不可变 Research Bundle ${input.archive.manifest.bundleAssetId}@${input.archive.manifest.bundleVersion}（Layer 1 全部通过，复现哈希 ${input.archive.manifest.reproducibilityHash.slice(0, 12)}）生成科研演示文稿或报告草稿。`,
      markdownReport,
      structuredMetrics: metrics,
      openuiReport,
      clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
    })
  }
}
