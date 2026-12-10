import { existsSync, globSync, readFileSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { z } from 'zod'
import type { EffectiveDiseasePack } from '@clinmesh/contracts/disease-pack'
import { adminDiseasePackExamRunInputSchema, dsapExamRunResponseSchema } from '@clinmesh/contracts/disease-pack-exam'
import { orderSetTemplateIds } from '@clinmesh/contracts/order-set-templates'
import { buildDsapStandardizedReport, isPackIdScanTarget, scanSourceTextForHardcodedPackIds } from '@clinmesh/core/disease-pack-exam'
import { type ActorContext } from './kernel/index.ts'
import { DiseasePackRuntimeError, resolveServerPackageAsset, verifyDeclaredOperatorsAgainstLocks, officialOperatorLockFileSchema, OFFICIAL_OPERATOR_LOCK_FILENAME, type DiseasePackGoldenBaselineProvider, type DiseasePackRegistry, type DiseasePackExamService } from './modules/clinical-evidence/index.ts'

const SERVER_EXTRA_PACK_SCAN_EXCLUSIONS: readonly RegExp[] = [
  /^apps\/server\/src\/application\/scenario-data\/pci-data\.ts$/,
  /^apps\/server\/src\/application\/scenario-data\/pci-selection-evidence\.ts$/,
  /^apps\/server\/src\/modules\/case-simulation\/domain\/pci-data\.ts$/,
  /^apps\/server\/src\/modules\/case-simulation\/domain\/pci-selection-evidence\.ts$/,
]

function isExemptPackIdScanLine(normalized: string, trimmed: string): boolean {
  if (
    normalized === 'packages/core/src/concept-vocabulary.ts'
    && /^publicVocabularyNode\('[^']+',\s*'家族性高胆固醇血症',/.test(trimmed)
  ) {
    return true
  }
  if (
    normalized === 'packages/contracts/src/order-set-templates.ts'
    && orderSetTemplateIds.some(id => trimmed === `'${id}',`)
  ) {
    return true
  }
  return false
}

function loadManifestKnownSourceCaseIds(baselineReferencePath?: string): Set<string> {
  const manifestBaselinePath = resolveServerPackageAsset('data/manifests/dsap-golden-baseline.json')
  const legacyBaselinePath = resolveServerPackageAsset('reference-data/dsap-golden-baseline.json')
  const candidatePath = baselineReferencePath
    ?? (existsSync(manifestBaselinePath) ? manifestBaselinePath : legacyBaselinePath)
  if (!existsSync(candidatePath)) {
    return new Set()
  }
  try {
    const parsed = frozenBaselineFileSchema.parse(JSON.parse(readFileSync(candidatePath, 'utf8')))
    return new Set(parsed.baselinePack.frozenCaseIds)
  } catch {
    return new Set()
  }
}

const frozenBaselineFileSchema = z.object({
  baselinePack: z.object({
    authoredPackHash: z.string().regex(/^[a-f0-9]{64}$/),
    authoredPackId: z.string().min(1),
    authoredPackVersion: z.string().min(1),
    extraGoldenPackHash: z.string().regex(/^[a-f0-9]{64}$/),
    extraGoldenPackId: z.string().min(1),
    extraGoldenPackVersion: z.string().min(1),
    frozenCaseIds: z.array(z.string().min(1)).length(10),
    guidelineTopicsCount: z.number().int().positive(),
    hospital: z.object({
      id: z.string().min(1),
      name: z.string().min(1),
    }).strict(),
    llmInvocationCount: z.literal(0),
  }).strict(),
  cases: z.array(z.unknown()).length(10),
  schemaVersion: z.literal('1'),
  stageResolution: z.unknown(),
  unprepopulatedEnforcement: z.unknown(),
}).strict()

function collectDeepJsonDiffs(
  expected: unknown,
  actual: unknown,
  path: string,
  diffs: string[],
  maxDiffs = 64,
): void {
  if (diffs.length >= maxDiffs) return
  if (Object.is(expected, actual)) return
  if (typeof expected !== typeof actual || expected === null || actual === null) {
    diffs.push(`${path}: 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`)
    return
  }
  if (Array.isArray(expected) || Array.isArray(actual)) {
    if (!Array.isArray(expected) || !Array.isArray(actual)) {
      diffs.push(`${path}: 数组与非数组类型不匹配`)
      return
    }
    if (expected.length !== actual.length) {
      diffs.push(`${path}.length: 期望 ${expected.length}，实际 ${actual.length}`)
    }
    const len = Math.min(expected.length, actual.length)
    for (let i = 0; i < len && diffs.length < maxDiffs; i += 1) {
      collectDeepJsonDiffs(expected[i], actual[i], `${path}[${i}]`, diffs, maxDiffs)
    }
    return
  }
  if (typeof expected === 'object' && typeof actual === 'object') {
    const expObj = expected as Record<string, unknown>
    const actObj = actual as Record<string, unknown>
    const allKeys = [...new Set([...Object.keys(expObj), ...Object.keys(actObj)])].sort()
    for (const key of allKeys) {
      if (diffs.length >= maxDiffs) break
      const hasExp = Object.hasOwn(expObj, key)
      const hasAct = Object.hasOwn(actObj, key)
      if (!hasExp) {
        diffs.push(`${path}.${key}: 实际多出字段 ${JSON.stringify(actObj[key])}`)
      } else if (!hasAct) {
        diffs.push(`${path}.${key}: 实际缺少字段（期望 ${JSON.stringify(expObj[key])}）`)
      } else {
        collectDeepJsonDiffs(expObj[key], actObj[key], `${path}.${key}`, diffs, maxDiffs)
      }
    }
    return
  }
  diffs.push(`${path}: 期望 ${String(expected)}，实际 ${String(actual)}`)
}

export interface RepositoryExamOptions {
  baselineProvider?: DiseasePackGoldenBaselineProvider | undefined
  baselineReferencePath?: string
  baselineRunner?: () => Promise<unknown>
  sourceScanRoot?: string
}

class RepositoryExamAudit {
  readonly #diseasePacks: { registry: DiseasePackRegistry }
  readonly #baselineProvider: DiseasePackGoldenBaselineProvider | undefined
  readonly #baselineReferencePath: string | undefined
  readonly #baselineRunner: (() => Promise<unknown>) | undefined
  readonly #sourceScanRoot: string

  constructor(registry: DiseasePackRegistry, options: RepositoryExamOptions) {
    this.#diseasePacks = { registry }
    this.#baselineProvider = options.baselineProvider
    this.#baselineReferencePath = options.baselineReferencePath
    this.#baselineRunner = options.baselineRunner
    this.#sourceScanRoot = options.sourceScanRoot ?? resolve(import.meta.dirname, '../../..')
  }

  async inspect(packs: readonly EffectiveDiseasePack[], requestedPackId?: string) {
    const known = new Set([...loadManifestKnownSourceCaseIds(this.#baselineReferencePath), ...(this.#baselineProvider?.knownSourceCaseIds ?? [])])
    for (const effective of packs) {
      for (const examCase of effective.pack.examSuite.cases) {
        if (examCase.sourceCaseId !== undefined && !known.has(examCase.sourceCaseId)) {
          throw new DiseasePackRuntimeError('EXAM_SOURCE_CASE_NOT_FOUND', `考卷病例 ${examCase.caseId} 引用的固化病例 ${examCase.sourceCaseId} 不存在`, 400)
        }
      }
    }
    const migrationCheck = await this.#verifyFrozenBaselineReferenceIntegrity()
    const packAdditionAudit = this.#measurePackAdditionAudit(packs, requestedPackId)
    const locks = officialOperatorLockFileSchema.parse(JSON.parse(readFileSync(resolveServerPackageAsset(`data/manifests/${OFFICIAL_OPERATOR_LOCK_FILENAME}`), 'utf8')))
    const lockProblems = packs.flatMap(effective => verifyDeclaredOperatorsAgainstLocks(effective.pack.manifest.id,
      effective.pack.manifest.operators.map(op => ({ id: op.id, version: op.version, implementationSha256: op.sha256 })),
      locks.packs[effective.pack.manifest.id] ?? [], { requireLockedOperators: true }))
    if (lockProblems.length > 0) throw new Error(`官方算子锁检查失败：${lockProblems.join('；')}`)
    return { migrationCheck, packAdditionAudit, passed: packAdditionAudit.platformChangesZero && migrationCheck.diffCount === 0 }
  }

  #collectPackIdScanViolations(sortedForbiddenIds: readonly string[]): {
    contractChangedFiles: string[]
    platformCodeChangedFiles: string[]
  } {
    const contractChangedSet = new Set<string>()
    const platformChangedSet = new Set<string>()
    if (sortedForbiddenIds.length === 0) {
      return { contractChangedFiles: [], platformCodeChangedFiles: [] }
    }

    const files = globSync('{apps,packages}/*/src/**/*.{ts,tsx}', { cwd: this.#sourceScanRoot })
      .map(item => item.split(sep).join('/'))
      .filter(relativePath => isPackIdScanTarget(relativePath, SERVER_EXTRA_PACK_SCAN_EXCLUSIONS))
      .sort()

    for (const relativePath of files) {
      const content = readFileSync(resolve(this.#sourceScanRoot, relativePath), 'utf8')
      const violations = scanSourceTextForHardcodedPackIds(
        relativePath,
        content,
        sortedForbiddenIds,
        isExemptPackIdScanLine,
        SERVER_EXTRA_PACK_SCAN_EXCLUSIONS,
      )
      if (violations.length === 0) continue
      if (relativePath.startsWith('packages/contracts/')) {
        contractChangedSet.add(relativePath)
      } else {
        platformChangedSet.add(relativePath)
      }
    }

    return {
      contractChangedFiles: [...contractChangedSet].sort(),
      platformCodeChangedFiles: [...platformChangedSet].sort(),
    }
  }

  #countPackDataJsonFiles(effectivePacks: readonly EffectiveDiseasePack[]): number {
    const fallbackRoot = resolveServerPackageAsset('disease-packs')
    const seenPackIds = new Set<string>()
    let totalFiles = 0
    for (const effective of effectivePacks) {
      const packId = effective.pack.manifest.id
      if (seenPackIds.has(packId)) continue
      seenPackIds.add(packId)
      const rootPackDir = resolve(this.#sourceScanRoot, 'apps/server/disease-packs', packId)
      const targetDir = existsSync(rootPackDir) ? rootPackDir : resolve(fallbackRoot, packId)
      if (existsSync(targetDir)) {
        totalFiles += globSync('**/*.json', { cwd: targetDir }).length
      }
    }
    return totalFiles
  }

  #countAddedEntriesForPacks(packs: readonly EffectiveDiseasePack[]) {
    return packs.reduce(
      (acc, effective) => ({
        examCases: acc.examCases + effective.pack.examSuite.cases.length,
        knowledgeClaims: acc.knowledgeClaims + (effective.pack.knowledgeSnapshots ?? []).reduce((sum, snap) => sum + snap.claims.length, 0),
        mappings: acc.mappings + (effective.pack.conceptVocabulary?.mappings.length ?? 0),
        questionnaireItems: acc.questionnaireItems + (effective.pack.questionnaireItems?.length ?? 0),
      }),
      { examCases: 0, knowledgeClaims: 0, mappings: 0, questionnaireItems: 0 },
    )
  }

  #measurePackAdditionAudit(effectivePacks: readonly EffectiveDiseasePack[], requestedPackId?: string) {
    const contractsDir = resolve(this.#sourceScanRoot, 'packages/contracts/src')
    const serverSrcDir = resolve(this.#sourceScanRoot, 'apps/server/src')
    const requestedPack = requestedPackId === undefined
      ? undefined
      : effectivePacks.find(item => item.pack.manifest.id === requestedPackId)

    if (!existsSync(contractsDir) || !existsSync(serverSrcDir)) {
      return {
        addedEntriesCount: this.#countAddedEntriesForPacks(requestedPack ? [requestedPack] : effectivePacks),
        contractChangedFiles: [],
        measurementBasis: 'unmeasured' as const,
        packDataFileCount: 0,
        platformChangesZero: false,
        platformCodeChangedFiles: [],
      }
    }

    const forbiddenIds = new Set<string>()
    for (const effective of [...this.#diseasePacks.registry.listEffective(), ...effectivePacks]) {
      forbiddenIds.add(effective.pack.manifest.id)
      for (const topic of effective.pack.guidelineTopics ?? []) {
        forbiddenIds.add(topic.id)
      }
      for (const orderSet of effective.pack.orderSets ?? []) {
        forbiddenIds.add(orderSet.id)
      }
    }
    const sortedForbiddenIds = [...forbiddenIds].sort()
    const scanResult = this.#collectPackIdScanViolations(sortedForbiddenIds)

    return {
      addedEntriesCount: this.#countAddedEntriesForPacks(requestedPack ? [requestedPack] : effectivePacks),
      contractChangedFiles: scanResult.contractChangedFiles,
      measurementBasis: 'static-source-scan' as const,
      packDataFileCount: this.#countPackDataJsonFiles(requestedPack ? [requestedPack] : effectivePacks),
      platformChangesZero: scanResult.contractChangedFiles.length === 0 && scanResult.platformCodeChangedFiles.length === 0,
      platformCodeChangedFiles: scanResult.platformCodeChangedFiles,
    }
  }

  async #verifyFrozenBaselineReferenceIntegrity(): Promise<{ diffCount: number; details: string[]; executed: boolean }> {
    const manifestBaselinePath = resolveServerPackageAsset('data/manifests/dsap-golden-baseline.json')
    const legacyBaselinePath = resolveServerPackageAsset('reference-data/dsap-golden-baseline.json')
    const baselinePath = this.#baselineReferencePath
      ?? (existsSync(manifestBaselinePath) ? manifestBaselinePath : legacyBaselinePath)
    if (!existsSync(baselinePath)) {
      return { details: ['缺少冻结基线参考文件 dsap-golden-baseline.json'], diffCount: 1, executed: false }
    }
    let raw: string
    let parsedBaseline: z.infer<typeof frozenBaselineFileSchema>
    try {
      raw = readFileSync(baselinePath, 'utf8')
      parsedBaseline = frozenBaselineFileSchema.parse(JSON.parse(raw))
    } catch (error) {
      return {
        details: [`冻结基线解析或结构校验失败：${error instanceof Error ? error.message : String(error)}`],
        diffCount: 1,
        executed: false,
      }
    }

    const fingerprintErrors: string[] = []
    for (const effective of this.#diseasePacks.registry.listEffective()) {
      if (!/^[a-f0-9]{64}$/.test(effective.contentHash)) {
        fingerprintErrors.push(`专病包 ${effective.pack.manifest.id} 指纹格式异常`)
      }
    }
    let baselineDiffs: string[] = []
    let executed = false
    try {
      const runner = this.#baselineRunner ?? (this.#baselineProvider === undefined ? undefined : () => this.#baselineProvider!.runBaseline())
      if (runner === undefined) {
        baselineDiffs = ['未配置冻结基线运行器，不能判定回归通过']
      } else {
        executed = true
        collectDeepJsonDiffs(parsedBaseline, await runner(), '$', baselineDiffs, 64)
      }
    } catch (error) {
      baselineDiffs = [`冻结基线实时对比执行失败：${error instanceof Error ? error.message : String(error)}`]
    }

    const details = [...fingerprintErrors, ...baselineDiffs]
    return { details, diffCount: details.length, executed }
  }
}

export async function runRepositoryDiseasePackExam(service: DiseasePackExamService, context: ActorContext, rawInput: unknown, options: RepositoryExamOptions = {}) {
  const input = adminDiseasePackExamRunInputSchema.parse(rawInput ?? {})
  const artifact = await service.runExamSuite(context, input)
  const registry = service.evaluationRegistry(input)
  const packs = input.packId === undefined ? registry.listEffective() : [registry.getEffective(input.packId, input.packVersion)]
  const audit = new RepositoryExamAudit(registry, { ...options, baselineProvider: options.baselineProvider ?? service.repositoryBaselineProvider })
  const { migrationCheck, packAdditionAudit, passed } = await audit.inspect(packs, input.packId)
  const sources = service.measureRepositorySources(artifact.report.generatedAt)
  const report = buildDsapStandardizedReport({
    generatedAt: artifact.report.generatedAt, inspectedPacks: packs, inspectedLedgers: sources.ledgers,
    migrationDiffCount: migrationCheck.diffCount, migrationDiffDetails: migrationCheck.details, packAdditionAudit,
    packRuns: artifact.report.packRuns, publicTrapRun: artifact.report.publicTrapRun,
    sourceSystemAgnostic: { concluded: sources.equivalenceVerified, equivalenceVerified: sources.equivalenceVerified, inspectedSourceSystems: sources.inspectedSourceSystems },
  })
  return dsapExamRunResponseSchema.parse({ passed: artifact.passed && passed, llmInvocationCount: 0, report: {
    ...report, gateVersion: 'repository-exam-v1', artifacts: artifact.report.artifacts,
    checks: { ...artifact.report.checks, sourceAudit: packAdditionAudit.measurementBasis === 'unmeasured' ? 'not-run' : 'executed',
      officialOperatorLocks: 'executed', frozenBaseline: migrationCheck.executed ? 'executed' : 'not-run' },
  } })
}
