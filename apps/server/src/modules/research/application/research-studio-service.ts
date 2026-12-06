import { createHash } from 'node:crypto'
import type { FieldDerivation } from '@clinmesh/contracts/data-policy'
import { RESEARCH_CLINICAL_FIREWALL_NOTICE } from '@clinmesh/contracts/research'
import {
  experimentOutputPayloadSchema,
  studyProtocolSchema,
  verifyAndBundleExperimentResponseSchema,
  type CheckStudyFeasibilityRequest,
  type CreateResearchExperimentRequest,
  type CreateResearchProjectRequest,
  type ExperimentOutputPayload,
  type LockedDatasetEntry,
  type RegisterResearchModelRequest,
  type ResearchAppDraftHandoffResponse,
  type ResearchBundleArchiveResponse,
  type ResearchExperiment,
  type ResearchModelRegistryEntry,
  type ResearchModelRegistryStatus,
  type ResearchOpenArtifactHandoffResponse,
  type ResearchProject,
  type StudyFeasibilityReport,
  type StudyProtocol,
  type UpdateResearchProjectRequest,
  type VerifyAndBundleExperimentRequest,
  type VerifyAndBundleExperimentResponse,
} from '@clinmesh/contracts/research-studio'
import { inferEffectiveDataNature } from '@clinmesh/data-foundation/policy-evaluator'
import { z } from 'zod'
import type { ClinMeshDatabase } from '../../../kernel/index.ts'
import type { AnalyticsPort } from '../../analytics/ports.ts'
import type { ComputePort } from '../../compute/ports.ts'
import type { DataGovernancePort } from '../../data-governance/ports.ts'
import { ResearchError } from '../domain/errors.ts'
import type { LockedDatasetPolicyContext } from '../domain/independent-verifier.ts'
import {
  DEFAULT_RESEARCH_PYPROJECT_TOML,
  DEFAULT_RESEARCH_UV_LOCK,
} from '../domain/playbook-templates.ts'
import { executeLockedResearchScriptTwice } from '../infra/local-python-runner.ts'
import { readParquetBytesToRows } from '../infra/parquet-row-reader.ts'
import { ResearchStudioRepository } from '../infra/research-studio-repository.ts'
import type { ResearchActorContext } from '../ports.ts'
import {
  IndependentVerifierService,
  type IsolatedResearchReviewerLlmPort,
} from './independent-verifier-service.ts'
import { ResearchBundleService } from './research-bundle-service.ts'
import { StudyFeasibilityService } from './study-feasibility-service.ts'

const RESEARCH_STUDIO_READ_ROLES: ReadonlySet<string> = new Set([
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

const RESEARCH_STUDIO_MUTATION_ROLES: ReadonlySet<string> = new Set([
  'administrator',
  'outpatient-doctor',
  'inpatient-doctor',
  'medical-records',
])

function assertStudioReadRole(actor: ResearchActorContext): void {
  if (!RESEARCH_STUDIO_READ_ROLES.has(actor.roleCode)) {
    throw new ResearchError(
      'RESEARCH_FORBIDDEN',
      `当前岗位（${actor.roleCode}）无权访问科研项目与复现包工作室。`,
      403,
    )
  }
}

function assertStudioMutationRole(actor: ResearchActorContext): void {
  if (!RESEARCH_STUDIO_MUTATION_ROLES.has(actor.roleCode)) {
    throw new ResearchError(
      'RESEARCH_FORBIDDEN',
      `当前岗位（${actor.roleCode}）无科研项目写操作权限，仅限医生、病案人员或管理员执行。`,
      403,
    )
  }
}

const datasetRowsJsonSchema = z.array(z.record(z.string(), z.unknown()))
const datasetEnvelopeSchema = z.object({
  rows: datasetRowsJsonSchema,
})

/**
 * RFC-4180 compliant CSV parser handling UTF-8 BOM, CRLF/LF line breaks,
 * quoted fields with embedded commas/newlines, and doubled-quote escapes (`""`).
 */
export function parseCsvTextToRows(csvText: string): Record<string, unknown>[] {
  const input = csvText.startsWith('\uFEFF') ? csvText.slice(1) : csvText
  const rawRows: string[][] = []
  let currentRow: string[] = []
  let currentField = ''
  let inQuotes = false
  let justClosedQuotes = false

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          currentField += '"'
          i += 1
        } else {
          inQuotes = false
          justClosedQuotes = true
        }
      } else {
        currentField += ch
      }
      continue
    }

    if (justClosedQuotes && (ch === ' ' || ch === '\t')) {
      continue
    }
    justClosedQuotes = false

    if (ch === '"' && currentField.trim().length === 0) {
      currentField = ''
      inQuotes = true
    } else if (ch === ',') {
      currentRow.push(currentField)
      currentField = ''
    } else if (ch === '\r') {
      if (input[i + 1] === '\n') {
        i += 1
      }
      currentRow.push(currentField)
      currentField = ''
      if (currentRow.some(cell => cell.trim().length > 0)) {
        rawRows.push(currentRow)
      }
      currentRow = []
    } else if (ch === '\n') {
      currentRow.push(currentField)
      currentField = ''
      if (currentRow.some(cell => cell.trim().length > 0)) {
        rawRows.push(currentRow)
      }
      currentRow = []
    } else {
      currentField += ch
    }
  }

  if (currentField.length > 0 || currentRow.length > 0) {
    currentRow.push(currentField)
    if (currentRow.some(cell => cell.trim().length > 0)) {
      rawRows.push(currentRow)
    }
  }

  if (rawRows.length < 2) return []
  const headers = rawRows[0]!.map(h => h.trim())
  const rows: Record<string, unknown>[] = []
  for (let i = 1; i < rawRows.length; i += 1) {
    const cells = rawRows[i]!
    const record: Record<string, unknown> = {}
    for (let j = 0; j < headers.length; j += 1) {
      const header = headers[j]
      if (!header) continue
      const raw = cells[j] ?? ''
      const trimmed = raw.trim()
      if (trimmed === '') {
        record[header] = null
      } else {
        const parsedNum = Number(trimmed)
        record[header] = Number.isFinite(parsedNum) ? parsedNum : raw
      }
    }
    rows.push(record)
  }
  return rows
}

export interface ResearchStudioServiceOptions {
  readonly database: ClinMeshDatabase
  readonly dataGovernance?: DataGovernancePort | undefined
  readonly analytics?: AnalyticsPort | undefined
  readonly compute?: ComputePort | undefined
  readonly layer2Reviewer?: IsolatedResearchReviewerLlmPort | undefined
}

export class ResearchStudioService {
  readonly #repo: ResearchStudioRepository
  readonly #dataGovernance: DataGovernancePort | undefined
  readonly #compute: ComputePort | undefined
  readonly #feasibilityService: StudyFeasibilityService
  readonly #verifierService: IndependentVerifierService
  readonly #bundleService: ResearchBundleService

  constructor(options: ResearchStudioServiceOptions) {
    this.#repo = new ResearchStudioRepository(options.database)
    this.#dataGovernance = options.dataGovernance
    this.#compute = options.compute
    this.#feasibilityService = new StudyFeasibilityService({
      dataGovernance: options.dataGovernance,
      analytics: options.analytics,
    })
    this.#verifierService = new IndependentVerifierService({
      layer2Reviewer: options.layer2Reviewer,
    })
    this.#bundleService = new ResearchBundleService({
      dataGovernance: options.dataGovernance,
      assertBundleSlotAvailable: (bundleAssetId, bundleVersion, workspaceId, bundleSha256) => {
        const existing = this.#repo.findExperimentByBundleAsset(bundleAssetId, bundleVersion)
        if (!existing) return
        if (existing.workspaceId !== workspaceId || existing.bundleSha256 !== bundleSha256) {
          throw new ResearchError(
            'BUNDLE_IMMUTABILITY_CONFLICT',
            `Research Bundle ${bundleAssetId}@${bundleVersion} 已被其他工作区或不同内容哈希占用，禁止覆盖。`,
            409,
          )
        }
      },
    })
  }

  get hasComputeRuntime(): boolean {
    return this.#compute !== undefined
  }

  // ── Projects ──────────────────────────────────────────────────────────────

  listProjects(actor: ResearchActorContext): ResearchProject[] {
    assertStudioReadRole(actor)
    return this.#repo.listProjects(actor.workspaceId)
  }

  getProjectDetail(
    actor: ResearchActorContext,
    projectId: string,
  ): {
    readonly project: ResearchProject
    readonly experiments: readonly ResearchExperiment[]
    readonly models: readonly ResearchModelRegistryEntry[]
    readonly clinicalFirewallNotice: typeof RESEARCH_CLINICAL_FIREWALL_NOTICE
  } {
    assertStudioReadRole(actor)
    const project = this.#repo.getProject(actor.workspaceId, projectId)
    if (!project) {
      throw new ResearchError('PROJECT_NOT_FOUND', `科研项目 ${projectId} 不存在。`, 404)
    }
    const experiments = this.#repo.listExperiments(actor.workspaceId, projectId)
    const models = this.#repo.listModels(actor.workspaceId, { projectId })
    return {
      project,
      experiments,
      models,
      clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
    }
  }

  createProject(
    actor: ResearchActorContext,
    input: CreateResearchProjectRequest,
  ): ResearchProject {
    assertStudioMutationRole(actor)
    return this.#repo.createProject(actor.workspaceId, actor.actorId, input)
  }

  updateProject(
    actor: ResearchActorContext,
    projectId: string,
    patch: UpdateResearchProjectRequest,
  ): ResearchProject {
    assertStudioMutationRole(actor)
    if (patch.status !== undefined && patch.status !== 'draft' && patch.status !== 'archived') {
      throw new ResearchError(
        'INVALID_PROJECT_STATUS_TRANSITION',
        `项目状态不允许手动切换为 "${patch.status}"，仅支持手动设置为 draft 或 archived。`,
        400,
      )
    }
    const updated = this.#repo.updateProject(actor.workspaceId, projectId, patch)
    if (!updated) {
      throw new ResearchError('PROJECT_NOT_FOUND', `科研项目 ${projectId} 不存在。`, 404)
    }
    return updated
  }

  deleteProject(
    actor: ResearchActorContext,
    projectId: string,
  ): {
    readonly deleted: true
    readonly projectId: string
    readonly clinicalFirewallNotice: typeof RESEARCH_CLINICAL_FIREWALL_NOTICE
  } {
    assertStudioMutationRole(actor)
    const ok = this.#repo.deleteProject(actor.workspaceId, projectId)
    if (!ok) {
      throw new ResearchError('PROJECT_NOT_FOUND', `科研项目 ${projectId} 不存在。`, 404)
    }
    return {
      deleted: true,
      projectId,
      clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
    }
  }

  // ── Feasibility ───────────────────────────────────────────────────────────

  async evaluateProtocolFeasibility(
    actor: ResearchActorContext,
    protocol: StudyProtocol,
  ): Promise<StudyFeasibilityReport> {
    assertStudioReadRole(actor)
    return this.#feasibilityService.evaluate(actor, studyProtocolSchema.parse(protocol))
  }

  async checkProjectFeasibility(
    actor: ResearchActorContext,
    projectId: string,
    input?: CheckStudyFeasibilityRequest,
  ): Promise<StudyFeasibilityReport> {
    assertStudioMutationRole(actor)
    const project = this.#repo.getProject(actor.workspaceId, projectId)
    if (!project) {
      throw new ResearchError('PROJECT_NOT_FOUND', `科研项目 ${projectId} 不存在。`, 404)
    }
    const targetProtocol = input?.protocolOverride !== undefined
      ? studyProtocolSchema.parse(input.protocolOverride)
      : project.protocol
    const report = await this.#feasibilityService.evaluate(actor, targetProtocol)
    this.#repo.saveProjectFeasibility(actor.workspaceId, projectId, report)
    return report
  }

  // ── Experiments ───────────────────────────────────────────────────────────

  #resolveDatasetLockAndPolicies(
    protocol: StudyProtocol,
  ): {
    readonly datasetLock: readonly LockedDatasetEntry[]
    readonly policyContexts: readonly LockedDatasetPolicyContext[]
  } {
    const datasetLock: LockedDatasetEntry[] = []
    const policyContexts: LockedDatasetPolicyContext[] = []

    for (const ref of protocol.datasetRefs) {
      const record = this.#dataGovernance?.catalog.getAsset(ref.assetId, ref.version)
      if (record) {
        const effectiveNature = inferEffectiveDataNature({
          classification: record.manifest.classification,
          origin: record.manifest.origin,
          nature: record.manifest.nature,
        })
        const fieldDerivations: FieldDerivation[] = []
        const contracts = this.#dataGovernance?.catalog.listContracts({ assetId: record.assetId }) ?? []
        for (const contractRecord of contracts) {
          for (const field of contractRecord.contract.fields) {
            if (field.derivation !== undefined) {
              fieldDerivations.push(field.derivation)
            }
          }
        }

        const entry: LockedDatasetEntry = {
          assetId: record.assetId,
          version: record.version,
          alias: ref.alias,
          role: ref.role,
          ...(record.manifest.storage.sha256 !== undefined ? { sha256: record.manifest.storage.sha256 } : {}),
          nature: effectiveNature,
          classification: record.manifest.classification,
          storageFormat: record.manifest.storage.format,
          storageUri: record.manifest.storage.uri,
        }
        datasetLock.push(entry)
        policyContexts.push({
          entry,
          catalogFound: true,
          origin: record.manifest.origin,
          usagePolicy: record.manifest.usagePolicy,
          ...(fieldDerivations.length > 0 ? { fieldDerivations } : {}),
          licenseRedistribution: record.manifest.license.redistribution,
          deidentificationNoDirectIdentifiers: record.manifest.deidentification?.noDirectIdentifiers,
        })
      } else {
        const missingEntry: LockedDatasetEntry = {
          assetId: ref.assetId,
          version: ref.version,
          alias: ref.alias,
          role: ref.role,
          nature: 'simulated',
          classification: 'synthetic',
        }
        datasetLock.push(missingEntry)
        policyContexts.push({
          entry: missingEntry,
          catalogFound: false,
          licenseRedistribution: false,
        })
      }
    }

    return { datasetLock, policyContexts }
  }

  async #loadPrimaryDatasetRowsFromBlobStore(
    datasetLock: readonly LockedDatasetEntry[],
  ): Promise<readonly Record<string, unknown>[] | undefined> {
    if (!this.#dataGovernance) return undefined
    const primary = datasetLock.find(d => d.role === 'primary') ?? datasetLock[0]
    if (!primary?.storageUri) return undefined

    const blobKey = primary.storageUri.startsWith('blob://')
      ? primary.storageUri.slice('blob://'.length)
      : primary.storageUri
    if (blobKey.startsWith('/') || blobKey.includes('..') || blobKey.includes('\\')) {
      return undefined
    }

    try {
      const bytes = await this.#dataGovernance.blobStore.get(blobKey)
      if (primary.sha256 !== undefined) {
        const actualSha = createHash('sha256').update(bytes).digest('hex')
        if (actualSha !== primary.sha256.toLowerCase()) {
          throw new ResearchError(
            'DATASET_CORRUPTED',
            `主数据集 ${primary.assetId}@${primary.version} SHA-256 完整性校验失败（预期 ${primary.sha256.slice(0, 12)}，实际 ${actualSha.slice(0, 12)}）。`,
            503,
          )
        }
      }

      const format = (primary.storageFormat ?? '').toLowerCase()
      if (format === 'parquet' || blobKey.toLowerCase().endsWith('.parquet')) {
        return await readParquetBytesToRows(bytes)
      }

      const text = new TextDecoder().decode(bytes)
      if (format === 'csv' || blobKey.toLowerCase().endsWith('.csv')) {
        return parseCsvTextToRows(text)
      }
      if (format === 'json' || blobKey.toLowerCase().endsWith('.json')) {
        const parsed: unknown = JSON.parse(text)
        const arrayCheck = datasetRowsJsonSchema.safeParse(parsed)
        if (arrayCheck.success) return arrayCheck.data
        const envCheck = datasetEnvelopeSchema.safeParse(parsed)
        if (envCheck.success) return envCheck.data.rows
      }
      if (format === 'ndjson' || format === 'jsonl' || blobKey.toLowerCase().endsWith('.jsonl')) {
        const rows: Record<string, unknown>[] = []
        for (const line of text.split(/\r?\n/)) {
          const trimmed = line.trim()
          if (!trimmed) continue
          const parsedRow = z.record(z.string(), z.unknown()).parse(JSON.parse(trimmed))
          rows.push(parsedRow)
        }
        return rows
      }
    } catch (error) {
      if (error instanceof ResearchError) throw error
      return undefined
    }
    return undefined
  }

  listExperiments(actor: ResearchActorContext, projectId: string): ResearchExperiment[] {
    assertStudioReadRole(actor)
    const project = this.#repo.getProject(actor.workspaceId, projectId)
    if (!project) {
      throw new ResearchError('PROJECT_NOT_FOUND', `科研项目 ${projectId} 不存在。`, 404)
    }
    return this.#repo.listExperiments(actor.workspaceId, projectId)
  }

  getExperiment(actor: ResearchActorContext, experimentId: string): ResearchExperiment {
    assertStudioReadRole(actor)
    const experiment = this.#repo.getExperiment(actor.workspaceId, experimentId)
    if (!experiment) {
      throw new ResearchError('EXPERIMENT_NOT_FOUND', `科研实验 ${experimentId} 不存在。`, 404)
    }
    return experiment
  }

  createExperiment(
    actor: ResearchActorContext,
    projectId: string,
    input: CreateResearchExperimentRequest,
  ): ResearchExperiment {
    assertStudioMutationRole(actor)
    const project = this.#repo.getProject(actor.workspaceId, projectId)
    if (!project) {
      throw new ResearchError('PROJECT_NOT_FOUND', `科研项目 ${projectId} 不存在。`, 404)
    }
    const { datasetLock } = this.#resolveDatasetLockAndPolicies(project.protocol)
    const pyprojectToml =
      input.pyprojectToml && input.pyprojectToml.trim().length > 0
        ? input.pyprojectToml
        : DEFAULT_RESEARCH_PYPROJECT_TOML
    const uvLock =
      input.uvLock && input.uvLock.trim().length > 0
        ? input.uvLock
        : DEFAULT_RESEARCH_UV_LOCK

    return this.#repo.createExperiment({
      workspaceId: actor.workspaceId,
      projectId: project.id,
      createdBy: actor.actorId,
      title: input.title,
      datasetLock,
      analysisScript: input.analysisScript,
      pyprojectToml,
      uvLock,
      computeJobId: input.computeJobId ?? null,
      outputs: input.outputs !== undefined ? experimentOutputPayloadSchema.parse(input.outputs) : null,
    })
  }

  async verifyAndBundleExperiment(
    actor: ResearchActorContext,
    experimentId: string,
    input: VerifyAndBundleExperimentRequest = {},
  ): Promise<VerifyAndBundleExperimentResponse> {
    assertStudioMutationRole(actor)
    const experiment = this.#repo.getExperiment(actor.workspaceId, experimentId)
    if (!experiment) {
      throw new ResearchError('EXPERIMENT_NOT_FOUND', `科研实验 ${experimentId} 不存在。`, 404)
    }
    if (experiment.status === 'bundled' || experiment.bundleBlobKey !== null) {
      throw new ResearchError(
        'BUNDLE_IMMUTABILITY_CONFLICT',
        `科研实验 ${experiment.id} 已发布不可变 Research Bundle（${experiment.bundleAssetId ?? 'bundle'}@${experiment.bundleVersion ?? 'published'}），禁止重新校验或覆盖。`,
        409,
        {
          experimentId: experiment.id,
          bundleAssetId: experiment.bundleAssetId,
          bundleVersion: experiment.bundleVersion,
        },
      )
    }
    const project = this.#repo.getProject(actor.workspaceId, experiment.projectId)
    if (!project) {
      throw new ResearchError('PROJECT_NOT_FOUND', `科研项目 ${experiment.projectId} 不存在。`, 404)
    }

    const { datasetLock, policyContexts } = this.#resolveDatasetLockAndPolicies(project.protocol)
    const enforcementMode = this.#dataGovernance?.getWorkspacePolicy(actor.workspaceId).enforcementMode ?? 'advisory'

    let outputs: ExperimentOutputPayload
    let rerunMetricsHash: string | undefined

    if (input.executeLocalPython === true) {
      const datasetRows = input.inputDatasetRows
        ?? (await this.#loadPrimaryDatasetRowsFromBlobStore(datasetLock))
      if (!datasetRows || datasetRows.length === 0) {
        throw new ResearchError(
          'DATASET_ROWS_UNAVAILABLE',
          '无法从请求参数或主数据集 BlobStore 加载可执行输入样本行。',
          400,
        )
      }
      try {
        const execResult = await executeLockedResearchScriptTwice({
          analysisScript: experiment.analysisScript,
          pyprojectToml: experiment.pyprojectToml || DEFAULT_RESEARCH_PYPROJECT_TOML,
          uvLock: experiment.uvLock || DEFAULT_RESEARCH_UV_LOCK,
          datasetRows,
          datasetLock,
        })
        outputs = execResult.outputs
        rerunMetricsHash = execResult.rerunMetricsHash
      } catch (error) {
        throw new ResearchError(
          'SCRIPT_EXECUTION_FAILED',
          error instanceof Error ? error.message : '分析脚本本地隔离执行失败。',
          422,
        )
      }
    } else if (input.outputOverride !== undefined) {
      outputs = experimentOutputPayloadSchema.parse(input.outputOverride)
      rerunMetricsHash = outputs.rerunMetricsHash
    } else if (experiment.outputs !== null) {
      outputs = experiment.outputs
      rerunMetricsHash = experiment.outputs.rerunMetricsHash
    } else {
      throw new ResearchError(
        'EXPERIMENT_OUTPUTS_MISSING',
        '实验尚无结构化输出结果；请传入 outputOverride 或启用 executeLocalPython 执行分析脚本。',
        400,
      )
    }

    const { report: verification, computedPrimaryHash } = await this.#verifierService.verify({
      protocol: project.protocol,
      datasetLock,
      datasetPolicyContexts: policyContexts,
      enforcementMode,
      analysisScript: experiment.analysisScript,
      outputs,
      rerunMetricsHash,
      runLayer2Review: input.runLayer2Review ?? true,
    })

    const publishBundle = input.publishBundle !== false

    if (!verification.layer1Passed || !verification.overallPassed) {
      // Persist failed verification diagnostics only — ZERO BlobStore / Catalog writes!
      const failedExp = this.#repo.updateExperimentVerificationAndBundle({
        workspaceId: actor.workspaceId,
        experimentId: experiment.id,
        status: 'failed-verification',
        datasetLock,
        outputs,
        verification,
        reproducibilityHash: null,
      })
      if (!failedExp) {
        throw new ResearchError(
          'BUNDLE_IMMUTABILITY_CONFLICT',
          `科研实验 ${experiment.id} 状态已变更或已锁定发布，无法更新校验状态。`,
          409,
        )
      }

      if (publishBundle) {
        throw new ResearchError(
          'VERIFICATION_FAILED',
          'Independent Verifier Layer 1 确定性硬门禁未通过，已阻断 Research Bundle 发布（零 BlobStore/Catalog 写入）。',
          422,
          {
            verification,
            experiment: failedExp,
            failedGates: verification.layer1Checks
              .filter(c => c.status === 'fail')
              .map(c => ({ code: c.code, message: c.message })),
          },
        )
      }

      return verifyAndBundleExperimentResponseSchema.parse({
        experiment: failedExp,
        verification,
        bundlePublished: false,
        clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
      })
    }

    if (!publishBundle) {
      const verifiedExp = this.#repo.updateExperimentVerificationAndBundle({
        workspaceId: actor.workspaceId,
        experimentId: experiment.id,
        status: 'verified',
        datasetLock,
        outputs: {
          ...outputs,
          primaryMetricsHash: computedPrimaryHash,
          rerunMetricsHash: rerunMetricsHash ?? computedPrimaryHash,
        },
        verification,
        reproducibilityHash: computedPrimaryHash,
      })
      if (!verifiedExp) {
        throw new ResearchError(
          'BUNDLE_IMMUTABILITY_CONFLICT',
          `科研实验 ${experiment.id} 状态已变更或已锁定发布，无法更新校验状态。`,
          409,
        )
      }

      return verifyAndBundleExperimentResponseSchema.parse({
        experiment: verifiedExp,
        verification,
        bundlePublished: false,
        clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
      })
    }

    const published = await this.#bundleService.publishBundle({
      actor,
      project,
      experiment,
      datasetLock,
      policyContexts,
      outputs: {
        ...outputs,
        primaryMetricsHash: computedPrimaryHash,
        rerunMetricsHash: rerunMetricsHash ?? computedPrimaryHash,
      },
      verification,
      reproducibilityHash: computedPrimaryHash,
      bundleVersion: input.bundleVersion,
    })

    const bundledExp = this.#repo.updateExperimentVerificationAndBundle({
      workspaceId: actor.workspaceId,
      experimentId: experiment.id,
      status: 'bundled',
      datasetLock,
      outputs: {
        ...outputs,
        primaryMetricsHash: computedPrimaryHash,
        rerunMetricsHash: rerunMetricsHash ?? computedPrimaryHash,
      },
      verification,
      reproducibilityHash: computedPrimaryHash,
      bundleAssetId: published.manifest.bundleAssetId,
      bundleVersion: published.manifest.bundleVersion,
      bundleBlobKey: published.manifestBlobKey,
      bundleSha256: published.bundleSha256,
    })
    if (!bundledExp) {
      throw new ResearchError(
        'BUNDLE_IMMUTABILITY_CONFLICT',
        `科研实验 ${experiment.id} 已被其他并发请求锁定发布。`,
        409,
      )
    }

    this.#repo.markProjectStatus(actor.workspaceId, project.id, 'verified')

    return verifyAndBundleExperimentResponseSchema.parse({
      experiment: bundledExp,
      verification,
      bundlePublished: true,
      bundleManifest: published.manifest,
      clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
    })
  }

  async getExperimentBundle(
    actor: ResearchActorContext,
    experimentId: string,
  ): Promise<ResearchBundleArchiveResponse> {
    assertStudioReadRole(actor)
    const experiment = this.#repo.getExperiment(actor.workspaceId, experimentId)
    if (!experiment) {
      throw new ResearchError('EXPERIMENT_NOT_FOUND', `科研实验 ${experimentId} 不存在。`, 404)
    }
    if (!experiment.bundleBlobKey || !experiment.bundleSha256) {
      throw new ResearchError(
        'BUNDLE_NOT_PUBLISHED',
        `科研实验 ${experimentId} 尚未通过 Layer 1 校验并发布不可变 Research Bundle。`,
        404,
      )
    }
    return this.#bundleService.loadBundleArchive(experiment.bundleBlobKey, {
      workspaceId: actor.workspaceId,
      experimentId: experiment.id,
      bundleSha256: experiment.bundleSha256,
    })
  }

  async handoffAppDraft(
    actor: ResearchActorContext,
    experimentId: string,
  ): Promise<ResearchAppDraftHandoffResponse> {
    assertStudioReadRole(actor)
    const experiment = this.#repo.getExperiment(actor.workspaceId, experimentId)
    if (!experiment) {
      throw new ResearchError('EXPERIMENT_NOT_FOUND', `科研实验 ${experimentId} 不存在。`, 404)
    }
    const project = this.#repo.getProject(actor.workspaceId, experiment.projectId)
    if (!project) {
      throw new ResearchError('PROJECT_NOT_FOUND', `科研项目 ${experiment.projectId} 不存在。`, 404)
    }
    const archive = await this.getExperimentBundle(actor, experimentId)
    return this.#bundleService.buildAppDraftHandoff({
      project,
      experiment,
      archive,
    })
  }

  async handoffOpenArtifact(
    actor: ResearchActorContext,
    experimentId: string,
  ): Promise<ResearchOpenArtifactHandoffResponse> {
    assertStudioReadRole(actor)
    const experiment = this.#repo.getExperiment(actor.workspaceId, experimentId)
    if (!experiment) {
      throw new ResearchError('EXPERIMENT_NOT_FOUND', `科研实验 ${experimentId} 不存在。`, 404)
    }
    const project = this.#repo.getProject(actor.workspaceId, experiment.projectId)
    if (!project) {
      throw new ResearchError('PROJECT_NOT_FOUND', `科研项目 ${experiment.projectId} 不存在。`, 404)
    }
    const archive = await this.getExperimentBundle(actor, experimentId)
    return this.#bundleService.buildOpenArtifactHandoff({
      project,
      experiment,
      archive,
    })
  }

  // ── Experimental Model Registry ───────────────────────────────────────────

  listModels(
    actor: ResearchActorContext,
    filter?: {
      readonly projectId?: string | undefined
      readonly status?: ResearchModelRegistryStatus | undefined
    },
  ): ResearchModelRegistryEntry[] {
    assertStudioReadRole(actor)
    return this.#repo.listModels(actor.workspaceId, filter)
  }

  registerModel(
    actor: ResearchActorContext,
    input: RegisterResearchModelRequest,
  ): ResearchModelRegistryEntry {
    assertStudioMutationRole(actor)
    const project = this.#repo.getProject(actor.workspaceId, input.projectId)
    if (!project) {
      throw new ResearchError('PROJECT_NOT_FOUND', `科研项目 ${input.projectId} 不存在。`, 404)
    }
    const experiment = this.#repo.getExperiment(actor.workspaceId, input.experimentId)
    if (!experiment || experiment.projectId !== project.id) {
      throw new ResearchError('EXPERIMENT_NOT_FOUND', `科研实验 ${input.experimentId} 不存在或不属于该项目。`, 404)
    }
    if (experiment.status !== 'verified' && experiment.status !== 'bundled') {
      throw new ResearchError(
        'EXPERIMENT_NOT_VERIFIED',
        '仅允许为已通过 Independent Verifier Layer 1 校验的实验登记研究模型资产。',
        422,
      )
    }
    const duplicate = this.#repo.getModelByNameVersion(actor.workspaceId, input.modelName, input.version)
    if (duplicate) {
      throw new ResearchError(
        'MODEL_VERSION_CONFLICT',
        `模型 ${input.modelName}@${input.version} 已在工作区模型清单中登记，禁止覆盖不可变版本。`,
        409,
      )
    }
    return this.#repo.registerModel(actor.workspaceId, actor.actorId, input)
  }
}
