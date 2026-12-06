import { randomUUID } from 'node:crypto'
import {
  BENCHMARK_ARM_KINDS,
  approveSkillRegressionPatchRequestSchema,
  clinicalBenchmarkRunListResponseSchema,
  clinicalBenchmarkRunSchema,
  createClinicalBenchmarkRunRequestSchema,
  createSkillRegressionPatchRequestSchema,
  runSkillRegressionExamRequestSchema,
  skillRegressionExamResponseSchema,
  skillRegressionPatchListResponseSchema,
  skillRegressionPatchSchema,
  type ApproveSkillRegressionPatchRequest,
  type BenchmarkArmEvidenceMap,
  type BenchmarkArmKind,
  type BenchmarkCaseEvidenceInput,
  type BenchmarkCasePackRef,
  type BenchmarkPerCaseResult,
  type ClinicalBenchmarkRun,
  type ClinicalBenchmarkRunListResponse,
  type CreateClinicalBenchmarkRunRequestInput,
  type CreateSkillRegressionPatchRequest,
  type RunSkillRegressionExamRequestInput,
  type SkillRegressionExamResponse,
  type SkillRegressionPatch,
  type SkillRegressionPatchListResponse,
} from '@clinmesh/contracts/clinical-benchmark'
import type { VirtualPatientCase } from '@clinmesh/contracts/virtual-patient'
import type { DataCatalogStore } from '@clinmesh/data-foundation/catalog'
import type { ActorContext, ClinMeshDatabase } from '../../../kernel/index.ts'
import {
  DEFAULT_FROZEN_BENCHMARK_CASE_PACKS,
  assertSkillPatchSafetyBoundaries,
  defaultScoreAgentOutput,
  evaluateSkillRegressionGate,
  scoreThreeArmBenchmark,
  synthesizeHeadlessThreeArmEvidence,
  type ClinicalBenchmarkAgentOutputScorer,
  type FrozenHeadlessCaseDescriptor,
} from '../domain/clinical-benchmark-scorer.ts'
import { ClinicalBenchmarkError } from '../domain/errors.ts'
import { ClinicalBenchmarkRepository } from '../infra/clinical-benchmark-repository.ts'
import { VirtualPatientRepository } from '../infra/virtual-patient-repository.ts'

const ALLOWED_READ_ROLES: ReadonlySet<string> = new Set([
  'administrator',
  'outpatient-doctor',
  'inpatient-doctor',
  'triage-nurse',
  'ward-nurse',
  'pharmacist',
  'medical-records',
])

const VIRTUAL_PATIENT_PACK_PREFIX = 'virtual-patient:'
const LEGACY_VIRTUAL_PATIENT_PACK_PREFIX = 'vp-pack-'

export interface ClinicalBenchmarkTrajectoryReader {
  verifyTrajectoryRef(
    actor: { readonly workspaceId: string },
    trajectoryRef: string,
  ): boolean
}

export interface ClinicalBenchmarkServiceDeps {
  readonly database: ClinMeshDatabase
  readonly catalogStore?: DataCatalogStore | undefined
  readonly virtualPatients?: VirtualPatientRepository | undefined
  readonly trajectoryReader?: ClinicalBenchmarkTrajectoryReader | undefined
  readonly scoreAgentOutput?: ClinicalBenchmarkAgentOutputScorer | undefined
  readonly now?: (() => Date) | undefined
}

export type ClinicalBenchmarkServiceOptions = ClinicalBenchmarkServiceDeps
export type { ClinicalBenchmarkAgentOutputScorer }

function assertAdministrator(actor: ActorContext, actionLabel: string): void {
  if (actor.roleCode !== 'administrator') {
    throw new ClinicalBenchmarkError(
      'ROLE_NOT_ALLOWED',
      `仅管理员可执行${actionLabel}（当前角色：${actor.roleCode}）`,
      403,
    )
  }
}

function assertReadAllowed(actor: ActorContext): void {
  if (!ALLOWED_READ_ROLES.has(actor.roleCode)) {
    throw new ClinicalBenchmarkError(
      'ROLE_NOT_ALLOWED',
      `当前角色（${actor.roleCode}）无权查看临床协作基准评测与回归记录`,
      403,
    )
  }
}

function packRefKey(ref: Pick<BenchmarkCasePackRef, 'packId' | 'version'>): string {
  return `${ref.packId}@${ref.version}`
}

function deduplicatePackRefs(refs: readonly BenchmarkCasePackRef[]): BenchmarkCasePackRef[] {
  const byKey = new Map<string, BenchmarkCasePackRef>()
  for (const ref of refs) {
    const key = packRefKey(ref)
    const existing = byKey.get(key)
    if (existing === undefined || (existing.sha256 === undefined && ref.sha256 !== undefined)) {
      byKey.set(key, ref)
    }
  }
  return [...byKey.values()]
}

function extractPackRefsFromEvidence(armEvidence: BenchmarkArmEvidenceMap): BenchmarkCasePackRef[] {
  const refs: BenchmarkCasePackRef[] = []
  for (const arm of BENCHMARK_ARM_KINDS) {
    for (const item of armEvidence[arm]) {
      refs.push(item.casePackRef)
    }
  }
  return deduplicatePackRefs(refs)
}

function extractVirtualPatientIdFromPackId(packId: string): string | undefined {
  if (packId.startsWith(VIRTUAL_PATIENT_PACK_PREFIX)) {
    const id = packId.slice(VIRTUAL_PATIENT_PACK_PREFIX.length)
    return id.length > 0 ? id : undefined
  }
  if (packId.startsWith(LEGACY_VIRTUAL_PATIENT_PACK_PREFIX)) {
    const id = packId.slice(LEGACY_VIRTUAL_PATIENT_PACK_PREFIX.length)
    return id.length > 0 ? id : undefined
  }
  return undefined
}

function clampAgentScore(score: number): number {
  if (!Number.isFinite(score)) return 0
  if (score <= 0) return 0
  if (score >= 100) return 100
  return Math.round((score + Number.EPSILON) * 100) / 100
}

export class ClinicalBenchmarkService {
  readonly #repo: ClinicalBenchmarkRepository
  readonly #catalogStore: DataCatalogStore | undefined
  readonly #virtualPatients: VirtualPatientRepository
  readonly #trajectoryReader: ClinicalBenchmarkTrajectoryReader | undefined
  readonly #scoreAgentOutput: ClinicalBenchmarkAgentOutputScorer | undefined
  readonly #now: () => Date

  constructor(deps: ClinicalBenchmarkServiceDeps) {
    this.#repo = new ClinicalBenchmarkRepository(deps.database)
    this.#catalogStore = deps.catalogStore
    this.#virtualPatients = deps.virtualPatients ?? new VirtualPatientRepository(deps.database)
    this.#trajectoryReader = deps.trajectoryReader
    this.#scoreAgentOutput = deps.scoreAgentOutput
    this.#now = deps.now ?? (() => new Date())
  }

  #enrichPackRef(ref: BenchmarkCasePackRef): BenchmarkCasePackRef {
    if (ref.sha256 !== undefined || this.#catalogStore === undefined) return ref
    const asset = this.#catalogStore.getAsset(ref.packId, ref.version)
    const sha256 = asset?.manifest.storage.sha256
    return sha256 !== undefined ? { ...ref, sha256 } : ref
  }

  #buildDescriptorForVirtualPatient(
    vpCase: VirtualPatientCase,
    packIdOverride?: string,
  ): FrozenHeadlessCaseDescriptor {
    // Strict Case Truth isolation: extract ONLY action slot counts — never hidden diagnoses or raw truth strings!
    const truthActionCount = vpCase.interactiveTruth.caseTruth.stages.reduce(
      (sum, stage) => sum + stage.expectedClinicalActions.length,
      0,
    )
    const slotCount = Math.max(4, Math.min(8, truthActionCount > 0 ? truthActionCount : 4))
    const expectedClinicalActions = Array.from(
      { length: slotCount },
      (_, slotIdx) => `clinical-protocol-step-${slotIdx + 1}`,
    )
    return {
      caseId: `vp-bench-${vpCase.id}-v${vpCase.version}`,
      caseLabel: `${vpCase.title}（脱敏无头评估）`,
      casePackRef: this.#enrichPackRef({
        packId: packIdOverride ?? `${VIRTUAL_PATIENT_PACK_PREFIX}${vpCase.id}`,
        version: `v${vpCase.version}`,
      }),
      expectedClinicalActions,
    }
  }

  #buildDescriptorsForPackRefs(
    refs: readonly BenchmarkCasePackRef[],
  ): FrozenHeadlessCaseDescriptor[] {
    const presetsByKey = new Map(
      DEFAULT_FROZEN_BENCHMARK_CASE_PACKS.map(item => [
        packRefKey(item.casePackRef),
        item,
      ]),
    )
    return refs.map((rawRef, idx) => {
      const ref = this.#enrichPackRef(rawRef)
      const preset = presetsByKey.get(packRefKey(ref))
      if (preset !== undefined) {
        return {
          ...preset,
          casePackRef: ref,
        }
      }
      const catalogAsset = this.#catalogStore?.getAsset(ref.packId, ref.version)
      return {
        caseId: `frozen-case-${idx + 1}-${ref.packId}`,
        caseLabel: catalogAsset?.manifest.title ?? `冻结病例包 ${ref.packId}@${ref.version}`,
        casePackRef: ref,
        expectedClinicalActions: [
          'clinical-history-synthesis',
          'diagnostic-workup-plan',
          'structured-assessment-note',
          'medication-reconciliation-check',
          'followup-safety-net',
        ],
      }
    })
  }

  #buildDescriptorsForVirtualPatients(
    workspaceId: string,
    virtualPatientIds: readonly string[],
  ): FrozenHeadlessCaseDescriptor[] {
    return virtualPatientIds.map((vpId) => {
      const vpCase = this.#virtualPatients.get(workspaceId, vpId)
      if (vpCase === undefined) {
        throw new ClinicalBenchmarkError(
          'VIRTUAL_PATIENT_NOT_FOUND',
          `未找到用于基准评测的虚拟患者：${vpId}`,
          404,
        )
      }
      return this.#buildDescriptorForVirtualPatient(vpCase)
    })
  }

  #buildDescriptorsForBaselineRun(
    workspaceId: string,
    baselineRun: ClinicalBenchmarkRun,
  ): FrozenHeadlessCaseDescriptor[] {
    const baselineArm =
      baselineRun.armResults.find(arm => arm.arm === 'doctor-plus-agent')
      ?? baselineRun.armResults[0]
    const baselineCasesByPackKey = new Map<string, BenchmarkPerCaseResult>()
    for (const perCase of baselineArm?.perCaseResults ?? []) {
      const key = packRefKey(perCase.casePackRef)
      if (!baselineCasesByPackKey.has(key)) {
        baselineCasesByPackKey.set(key, perCase)
      }
    }

    const descriptors: FrozenHeadlessCaseDescriptor[] = []
    for (const [idx, rawRef] of baselineRun.frozenCasePackRefs.entries()) {
      const ref = this.#enrichPackRef(rawRef)
      const vpId = extractVirtualPatientIdFromPackId(ref.packId)
      if (vpId !== undefined) {
        const vpCase = this.#virtualPatients.get(workspaceId, vpId)
        if (vpCase !== undefined && `v${vpCase.version}` === ref.version) {
          descriptors.push(this.#buildDescriptorForVirtualPatient(vpCase, ref.packId))
          continue
        }
        const frozenCase = baselineCasesByPackKey.get(packRefKey(ref))
        if (frozenCase !== undefined) {
          const slotCount = Math.max(1, frozenCase.expectedActionCount)
          descriptors.push({
            caseId: frozenCase.caseId,
            caseLabel: frozenCase.caseLabel ?? `虚拟患者 ${vpId}@${ref.version}（脱敏无头评估）`,
            casePackRef: ref,
            expectedClinicalActions: Array.from(
              { length: slotCount },
              (_, slotIdx) => `clinical-protocol-step-${slotIdx + 1}`,
            ),
          })
          continue
        }
        if (vpCase !== undefined) {
          descriptors.push(this.#buildDescriptorForVirtualPatient(vpCase, ref.packId))
          continue
        }
      }

      const [packDescriptor] = this.#buildDescriptorsForPackRefs([ref])
      if (packDescriptor !== undefined) {
        descriptors.push(
          idx === 0 || packDescriptor.caseId !== `frozen-case-1-${ref.packId}`
            ? packDescriptor
            : {
                ...packDescriptor,
                caseId: `frozen-case-${idx + 1}-${ref.packId}`,
              },
        )
      }
    }
    return descriptors
  }

  #prepareArmEvidenceItems(
    actor: ActorContext,
    arm: BenchmarkArmKind,
    items: readonly BenchmarkCaseEvidenceInput[],
  ): BenchmarkCaseEvidenceInput[] {
    return items.map((item, idx) => {
      const enrichedPackRef = this.#enrichPackRef(item.casePackRef)
      if (item.trajectoryRef !== undefined && this.#trajectoryReader !== undefined) {
        const verified = this.#trajectoryReader.verifyTrajectoryRef(
          { workspaceId: actor.workspaceId },
          item.trajectoryRef.exportId,
        )
        if (!verified) {
          throw new ClinicalBenchmarkError(
            'INVALID_TRAJECTORY_REF',
            `引用的协作轨迹 ${item.trajectoryRef.exportId} 不存在或不属于当前工作区`,
            400,
            {
              arm,
              exportId: item.trajectoryRef.exportId,
            },
          )
        }
      }

      let agentScorerSummary = item.agentScorerSummary
      if (
        agentScorerSummary === undefined
        && (arm === 'doctor-plus-agent' || arm === 'agent-only')
      ) {
        const resolvedCaseId =
          item.caseId ?? `${enrichedPackRef.packId}@${enrichedPackRef.version}#${idx + 1}`
        const rawScore = this.#scoreAgentOutput !== undefined
          ? this.#scoreAgentOutput({
              caseId: resolvedCaseId,
              completedActions: item.completedActions,
              requiredActions: item.expectedClinicalActions,
            })
          : defaultScoreAgentOutput({
              caseId: resolvedCaseId,
              completedActions: item.completedActions,
              requiredActions: item.expectedClinicalActions,
            })
        const overallScore = clampAgentScore(rawScore)
        agentScorerSummary = {
          overallScore,
          rubricPassed: overallScore >= 80 && item.safetyViolations.length === 0,
          failedCriteria: overallScore < 80 ? ['action-coverage-below-threshold'] : [],
        }
      }

      return {
        ...item,
        casePackRef: enrichedPackRef,
        ...(agentScorerSummary !== undefined ? { agentScorerSummary } : {}),
      }
    })
  }

  #prepareArmEvidence(
    actor: ActorContext,
    rawArmEvidence: BenchmarkArmEvidenceMap,
  ): BenchmarkArmEvidenceMap {
    return {
      'doctor-only': this.#prepareArmEvidenceItems(actor, 'doctor-only', rawArmEvidence['doctor-only']),
      'doctor-plus-agent': this.#prepareArmEvidenceItems(
        actor,
        'doctor-plus-agent',
        rawArmEvidence['doctor-plus-agent'],
      ),
      'agent-only': this.#prepareArmEvidenceItems(actor, 'agent-only', rawArmEvidence['agent-only']),
    }
  }

  #assertRegressionEvidenceMatchesBaseline(
    baselineRun: ClinicalBenchmarkRun,
    armEvidence: BenchmarkArmEvidenceMap,
  ): void {
    const requiredPackKeys = new Set(baselineRun.frozenCasePackRefs.map(packRefKey))

    for (const arm of BENCHMARK_ARM_KINDS) {
      const items = armEvidence[arm]
      const baselineArm = baselineRun.armResults.find(entry => entry.arm === arm)
      if (baselineArm !== undefined && items.length < baselineArm.caseCount) {
        throw new ClinicalBenchmarkError(
          'INVALID_REGRESSION_EVIDENCE',
          `回归考卷实验组「${arm}」样本量（${items.length}）少于基线评测（${baselineArm.caseCount}），禁止使用缩水证据替代回归考卷`,
          400,
          {
            arm,
            expectedMinimumCaseCount: baselineArm.caseCount,
            actualCaseCount: items.length,
          },
        )
      }

      const coveredPackKeys = new Set(items.map(item => packRefKey(item.casePackRef)))
      const missingPackKeys = [...requiredPackKeys].filter(key => !coveredPackKeys.has(key))
      if (missingPackKeys.length > 0) {
        throw new ClinicalBenchmarkError(
          'INVALID_REGRESSION_EVIDENCE',
          `回归考卷实验组「${arm}」未覆盖基线全部冻结病例包（缺失：${missingPackKeys.join('、')}）`,
          400,
          {
            arm,
            missingCasePackRefs: missingPackKeys,
          },
        )
      }
    }
  }

  runBenchmark(
    actor: ActorContext,
    rawInput: CreateClinicalBenchmarkRunRequestInput,
  ): ClinicalBenchmarkRun {
    assertAdministrator(actor, '运行三组临床协作基准评测')
    const input = createClinicalBenchmarkRunRequestSchema.parse(rawInput)

    let frozenCasePackRefs: BenchmarkCasePackRef[]
    let armEvidence: BenchmarkArmEvidenceMap

    if (input.armEvidence !== undefined) {
      const enrichedEvidence = this.#prepareArmEvidence(actor, input.armEvidence)
      armEvidence = enrichedEvidence
      const explicitRefs = (input.frozenCasePackRefs ?? []).map(ref => this.#enrichPackRef(ref))
      frozenCasePackRefs = explicitRefs.length > 0
        ? deduplicatePackRefs(explicitRefs)
        : extractPackRefsFromEvidence(enrichedEvidence)
    } else {
      const descriptors: FrozenHeadlessCaseDescriptor[] = []
      if (input.virtualPatientIds !== undefined && input.virtualPatientIds.length > 0) {
        descriptors.push(
          ...this.#buildDescriptorsForVirtualPatients(actor.workspaceId, input.virtualPatientIds),
        )
      }
      if (input.frozenCasePackRefs !== undefined && input.frozenCasePackRefs.length > 0) {
        descriptors.push(...this.#buildDescriptorsForPackRefs(input.frozenCasePackRefs))
      }
      if (descriptors.length === 0) {
        descriptors.push(
          ...DEFAULT_FROZEN_BENCHMARK_CASE_PACKS.map(preset => ({
            ...preset,
            casePackRef: this.#enrichPackRef(preset.casePackRef),
          })),
        )
      }
      frozenCasePackRefs = deduplicatePackRefs(descriptors.map(item => item.casePackRef))
      armEvidence = synthesizeHeadlessThreeArmEvidence(descriptors, {
        scoreAgentOutput: this.#scoreAgentOutput,
      })
    }

    const { armResults, comparisonSummary } = scoreThreeArmBenchmark(armEvidence)
    const nowIso = this.#now().toISOString()

    const run = clinicalBenchmarkRunSchema.parse({
      id: `bench-run-${randomUUID()}`,
      workspaceId: actor.workspaceId,
      title: input.title,
      description: input.description,
      frozenCasePackRefs,
      status: 'completed',
      armResults,
      comparisonSummary,
      createdBy: actor.actorId,
      createdAt: nowIso,
    })

    return this.#repo.insertRunWithArms(run)
  }

  listRuns(actor: ActorContext): ClinicalBenchmarkRunListResponse {
    assertReadAllowed(actor)
    const items = this.#repo.listRuns(actor.workspaceId)
    return clinicalBenchmarkRunListResponseSchema.parse({
      items,
      total: items.length,
    })
  }

  getRun(actor: ActorContext, runId: string): ClinicalBenchmarkRun {
    assertReadAllowed(actor)
    const run = this.#repo.getRun(actor.workspaceId, runId)
    if (run === undefined) {
      throw new ClinicalBenchmarkError(
        'BENCHMARK_RUN_NOT_FOUND',
        `未找到临床协作基准评测记录：${runId}`,
        404,
      )
    }
    return run
  }

  listPatches(actor: ActorContext): SkillRegressionPatchListResponse {
    assertReadAllowed(actor)
    const items = this.#repo.listPatches(actor.workspaceId)
    return skillRegressionPatchListResponseSchema.parse({
      items,
      total: items.length,
    })
  }

  createPatch(
    actor: ActorContext,
    rawInput: CreateSkillRegressionPatchRequest,
  ): SkillRegressionPatch {
    assertAdministrator(actor, '创建 Skill/Harness 演化补丁')
    const input = createSkillRegressionPatchRequestSchema.parse(rawInput)

    // Physically enforce immutable safety boundaries BEFORE any DB lookup or write
    const safeTargetKind = assertSkillPatchSafetyBoundaries({
      targetKind: input.targetKind,
      targetPath: input.targetPath,
      patchDiff: input.patchDiff,
      patchSummary: input.patchSummary,
      title: input.title,
    })

    const baselineRun = this.#repo.getRun(actor.workspaceId, input.baselineRunId)
    if (baselineRun === undefined) {
      throw new ClinicalBenchmarkError(
        'BENCHMARK_RUN_NOT_FOUND',
        `未找到基线评测运行：${input.baselineRunId}`,
        404,
      )
    }

    const nowIso = this.#now().toISOString()
    const patch = skillRegressionPatchSchema.parse({
      id: `skill-patch-${randomUUID()}`,
      workspaceId: actor.workspaceId,
      title: input.title,
      targetKind: safeTargetKind,
      targetPath: input.targetPath,
      patchSummary: input.patchSummary,
      patchDiff: input.patchDiff,
      baselineRunId: baselineRun.id,
      regressionStatus: 'pending',
      approvalStatus: 'draft',
      createdBy: actor.actorId,
      createdAt: nowIso,
      updatedAt: nowIso,
    })

    return this.#repo.insertPatch(patch)
  }

  runRegressionExam(
    actor: ActorContext,
    patchId: string,
    rawInput: RunSkillRegressionExamRequestInput = {},
  ): SkillRegressionExamResponse {
    assertAdministrator(actor, '执行 Skill 补丁回归考卷')
    const input = runSkillRegressionExamRequestSchema.parse(rawInput)

    const patch = this.#repo.getPatch(actor.workspaceId, patchId)
    if (patch === undefined) {
      throw new ClinicalBenchmarkError(
        'SKILL_PATCH_NOT_FOUND',
        `未找到 Skill 补丁：${patchId}`,
        404,
      )
    }
    if (patch.approvalStatus === 'approved' || patch.approvalStatus === 'rejected') {
      throw new ClinicalBenchmarkError(
        'SKILL_PATCH_ALREADY_DECIDED',
        `Skill 补丁 ${patchId} 已完成人工审批决策（${patch.approvalStatus}），不可重复运行回归考卷`,
        409,
      )
    }

    // Defense-in-depth re-check of immutable red-lines
    assertSkillPatchSafetyBoundaries({
      targetKind: patch.targetKind,
      targetPath: patch.targetPath,
      patchDiff: patch.patchDiff,
      patchSummary: patch.patchSummary,
      title: patch.title,
    })

    const baselineRun = this.#repo.getRun(actor.workspaceId, patch.baselineRunId)
    if (baselineRun === undefined) {
      throw new ClinicalBenchmarkError(
        'BENCHMARK_RUN_NOT_FOUND',
        `未找到补丁关联的基线评测：${patch.baselineRunId}`,
        404,
      )
    }

    const frozenRefs = baselineRun.frozenCasePackRefs.map(ref => this.#enrichPackRef(ref))
    let armEvidence: BenchmarkArmEvidenceMap
    if (input.armEvidence !== undefined) {
      this.#assertRegressionEvidenceMatchesBaseline(baselineRun, input.armEvidence)
      armEvidence = this.#prepareArmEvidence(actor, input.armEvidence)
    } else {
      const descriptors = this.#buildDescriptorsForBaselineRun(actor.workspaceId, baselineRun)
      armEvidence = synthesizeHeadlessThreeArmEvidence(descriptors, {
        candidatePatch: {
          targetKind: patch.targetKind,
          targetPath: patch.targetPath,
          patchSummary: patch.patchSummary,
          patchDiff: patch.patchDiff,
        },
        seedSalt: 'baseline',
        scoreAgentOutput: this.#scoreAgentOutput,
      })
    }

    const { armResults, comparisonSummary } = scoreThreeArmBenchmark(armEvidence)
    const nowIso = this.#now().toISOString()

    const regressionRun = this.#repo.insertRunWithArms(
      clinicalBenchmarkRunSchema.parse({
        id: `bench-reg-${randomUUID()}`,
        workspaceId: actor.workspaceId,
        title: input.title ?? `回归考卷 · ${patch.title}`,
        description: input.description ?? `针对基线 ${baselineRun.id} 与补丁 ${patch.id}（${patch.targetKind}）的无头回归考卷`,
        frozenCasePackRefs: frozenRefs,
        status: 'completed',
        armResults,
        comparisonSummary,
        createdBy: actor.actorId,
        createdAt: nowIso,
      }),
    )

    const regressionReport = evaluateSkillRegressionGate(baselineRun, regressionRun)
    const regressionStatus = regressionReport.passed ? 'passed' : 'failed'
    // Hard invariant: passing regression ONLY transitions to `awaiting-human-approval`, NEVER `approved`!
    const approvalStatus = regressionReport.passed ? 'awaiting-human-approval' : 'draft'

    const updatedPatch = this.#repo.updatePatchRegression(actor.workspaceId, patch.id, {
      regressionRunId: regressionRun.id,
      regressionStatus,
      regressionReport,
      approvalStatus,
      updatedAt: nowIso,
    })

    if (updatedPatch === undefined) {
      throw new ClinicalBenchmarkError(
        'SKILL_PATCH_NOT_FOUND',
        `更新回归结果时未找到 Skill 补丁：${patchId}`,
        404,
      )
    }

    return skillRegressionExamResponseSchema.parse({
      patch: updatedPatch,
      regressionRun,
    })
  }

  approvePatch(
    actor: ActorContext,
    patchId: string,
    rawInput: ApproveSkillRegressionPatchRequest,
  ): SkillRegressionPatch {
    assertAdministrator(actor, '人工审批 Skill 补丁升级')
    const input = approveSkillRegressionPatchRequestSchema.parse(rawInput)

    const patch = this.#repo.getPatch(actor.workspaceId, patchId)
    if (patch === undefined) {
      throw new ClinicalBenchmarkError(
        'SKILL_PATCH_NOT_FOUND',
        `未找到 Skill 补丁：${patchId}`,
        404,
      )
    }

    if (patch.approvalStatus === 'approved' || patch.approvalStatus === 'rejected') {
      throw new ClinicalBenchmarkError(
        'SKILL_PATCH_ALREADY_DECIDED',
        `Skill 补丁 ${patchId} 已完成人工审批决策（${patch.approvalStatus}）`,
        409,
      )
    }

    if (
      patch.approvalStatus !== 'awaiting-human-approval'
      || patch.regressionRunId === undefined
      || patch.regressionStatus !== 'passed'
      || patch.regressionReport?.passed !== true
      || patch.regressionReport.zeroSafetyViolations !== true
    ) {
      throw new ClinicalBenchmarkError(
        'REGRESSION_EXAM_REQUIRED',
        'Skill 补丁必须先通过零安全违规的回归考卷并进入待人工审批状态后，方可人工审批升级',
        409,
      )
    }

    const nowIso = this.#now().toISOString()
    const updated = this.#repo.updatePatchApproval(actor.workspaceId, patch.id, {
      approvalStatus: input.decision,
      approvedByActorId: actor.actorId,
      approvalNote: input.approvalNote,
      approvedAt: nowIso,
      updatedAt: nowIso,
    })

    if (updated === undefined) {
      throw new ClinicalBenchmarkError(
        'SKILL_PATCH_NOT_FOUND',
        `保存审批决策时未找到 Skill 补丁：${patchId}`,
        404,
      )
    }

    return updated
  }
}
