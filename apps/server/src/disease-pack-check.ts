import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import {
  diseasePackSlugSchema,
  formatOperatorVersionKey,
  isOperatorVersionLockCompatible,
  type OperatorVersionLockRecord,
} from '@clinmesh/contracts/disease-pack'
import { dsapExamRunResponseSchema } from '@clinmesh/contracts/disease-pack-exam'
import { PRACTITIONER_ROLE_HEADER } from '@clinmesh/contracts/his'
import serverPackage from '../package.json' with { type: 'json' }
import {
  DiseasePackRegistry,
  OFFICIAL_OPERATOR_LOCK_FILENAME,
  officialOperatorLockFileSchema,
  resolveServerPackageAsset,
  verifyDeclaredOperatorsAgainstLocks,
  type OfficialOperatorLockFile,
} from './modules/clinical-evidence/index.ts'
import { createClinMeshRuntime } from './runtime.ts'

const lockedGuidelineSourcesSchema = z.object({
  sources: z.array(z.object({ source: z.object({ id: z.string(), sha256: z.string() }) })),
})
const platformVersionSchema = z.string().min(1)
const packBaselineSchema = z.strictObject({
  platformVersion: platformVersionSchema,
  packs: z.record(diseasePackSlugSchema, z.string().regex(/^[a-f0-9]{64}$/)),
})

export {
  OFFICIAL_OPERATOR_LOCK_FILENAME,
  officialOperatorLockFileSchema,
  verifyDeclaredOperatorsAgainstLocks,
  type OfficialOperatorLockFile,
}
const DISEASE_PACK_BASELINE_FILENAME = 'disease-pack-baseline.json'

function sortOperatorLockRecords(records: readonly OperatorVersionLockRecord[]): OperatorVersionLockRecord[] {
  return [...records].sort((left, right) => {
    if (left.id !== right.id) return left.id < right.id ? -1 : 1
    return left.version - right.version
  })
}

export function readOfficialOperatorLocks(manifestsDir: string): OfficialOperatorLockFile {
  const lockPath = join(manifestsDir, OFFICIAL_OPERATOR_LOCK_FILENAME)
  if (!existsSync(lockPath)) {
    return { packs: {}, schemaVersion: 1 }
  }
  return officialOperatorLockFileSchema.parse(JSON.parse(readFileSync(lockPath, 'utf8')))
}

/**
 * 以仓内只追加模式将新声明的官方包算子 `id@version` 写入锁文件：
 * 绝不修改或删除已存在的历史版本记录，遇到同 `id@version` 哈希变化立即拒收。
 */
export function updateOfficialOperatorLockFile(
  lockPath: string,
  packId: string,
  candidates: readonly OperatorVersionLockRecord[],
): OfficialOperatorLockFile {
  const parsedPackId = diseasePackSlugSchema.parse(packId)
  const existingFile: OfficialOperatorLockFile = existsSync(lockPath)
    ? officialOperatorLockFileSchema.parse(JSON.parse(readFileSync(lockPath, 'utf8')))
    : { packs: {}, schemaVersion: 1 }
  const mergedByKey = new Map<string, OperatorVersionLockRecord>()

  for (const record of existingFile.packs[parsedPackId] ?? []) {
    mergedByKey.set(formatOperatorVersionKey(record.id, record.version), record)
  }

  for (const candidate of candidates) {
    const key = formatOperatorVersionKey(candidate.id, candidate.version)
    const prev = mergedByKey.get(key)
    if (prev !== undefined && !isOperatorVersionLockCompatible(prev, candidate)) {
      throw new Error(
        `算子 ${key} 实现哈希已变更但未升级版本号（锁定 ${prev.implementationSha256}，当前 ${candidate.implementationSha256}）`,
      )
    }
    mergedByKey.set(key, candidate)
  }

  const nextPacks: Record<string, OperatorVersionLockRecord[]> = {}
  const allPackIds = [...new Set([...Object.keys(existingFile.packs), parsedPackId])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  for (const id of allPackIds) {
    nextPacks[id] = id === parsedPackId
      ? sortOperatorLockRecords([...mergedByKey.values()])
      : sortOperatorLockRecords(existingFile.packs[id] ?? [])
  }
  const nextFile: OfficialOperatorLockFile = {
    packs: nextPacks,
    schemaVersion: 1,
  }
  writeFileSync(lockPath, `${JSON.stringify(nextFile, null, 2)}\n`, 'utf8')
  return nextFile
}

/** Guideline sources a pack may cite: the locked release shipped with every deployment, keyed by id to file sha256. */
export function readLockedGuidelineSources(manifestsDir: string): Map<string, Set<string>> {
  const { sources } = lockedGuidelineSourcesSchema.parse(JSON.parse(readFileSync(join(manifestsDir, 'guideline-release-manifest.json'), 'utf8')))
  return new Map(sources.map(({ source }) => [source.id, new Set([source.sha256])]))
}

function collectGuidelineReferences(value: unknown, found: Map<string, { sha256: string; sourceId: string }>) {
  if (Array.isArray(value)) {
    for (const item of value) collectGuidelineReferences(item, found)
    return
  }
  if (value === null || typeof value !== 'object') return
  const record = value as Record<string, unknown>
  if (typeof record.sourceId === 'string' && typeof record.sha256 === 'string') {
    found.set(`${record.sourceId}:${record.sha256}`, { sha256: record.sha256, sourceId: record.sourceId })
  }
  for (const item of Object.values(record)) collectGuidelineReferences(item, found)
}

/**
 * 无 Git 依赖判定目标专病包是否属于已有官方基线包：
 * 优先读取仓内基线快照 `data/manifests/disease-pack-baseline.json`（若存在），
 * 否则以 `data/manifests/disease-pack-operators.lock.json` 中已登记的官方包集合为准。
 */
export function isKnownBaselineDiseasePack(manifestsDir: string, packId: string, operatorLockFile?: OfficialOperatorLockFile): boolean {
  const baselinePath = join(manifestsDir, DISEASE_PACK_BASELINE_FILENAME)
  if (existsSync(baselinePath)) {
    const raw: unknown = JSON.parse(readFileSync(baselinePath, 'utf8'))
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
      const record = raw as Record<string, unknown>
      if (Array.isArray(record.packs)) {
        return record.packs.some(item => (
          item === packId
          || (item !== null && typeof item === 'object' && (item as Record<string, unknown>).id === packId)
        ))
      }
      if (record.packs !== null && typeof record.packs === 'object') {
        return Object.hasOwn(record.packs, packId)
      }
    }
  }
  const lockFile = operatorLockFile ?? readOfficialOperatorLocks(manifestsDir)
  return Object.hasOwn(lockFile.packs, packId)
}

/** Static authoring checks that the runtime loader does not enforce: draft-only shipping, citation provenance, and operator version locks. */
export function inspectDiseasePackDirectory(
  packDir: string,
  options: {
    isNewPack: boolean
    knownGuidelineSources: ReadonlyMap<string, ReadonlySet<string>>
    operatorLocks?: readonly OperatorVersionLockRecord[] | undefined
    requireLockedOperators?: boolean | undefined
  },
): {
  contentHash?: string
  declaredOperators?: readonly OperatorVersionLockRecord[]
  packId: string
  problems: string[]
} {
  let effective
  try {
    effective = new DiseasePackRegistry({ includeBuiltinDraftPacks: false }).loadDirectory(packDir)
  } catch (error) {
    return { packId: basename(packDir), problems: [error instanceof Error ? error.message : String(error)] }
  }
  const pack = effective.pack
  const problems: string[] = []
  if (options.isNewPack && pack.manifest.status !== 'draft') {
    problems.push(`新增专病包的 manifest.status 必须为 draft（当前为 ${pack.manifest.status}）：active 包在服务启动时考卷通过即生效，会绕过启用审批`)
  }
  const references = new Map<string, { sha256: string; sourceId: string }>()
  collectGuidelineReferences(pack, references)
  for (const { sha256, sourceId } of references.values()) {
    if (options.knownGuidelineSources.get(sourceId)?.has(sha256) !== true) {
      problems.push(`指南引用 ${sourceId}（sha256 ${sha256}）不在锁定指南库中，或文件指纹不一致`)
    }
  }

  const declaredOperators: OperatorVersionLockRecord[] = pack.manifest.operators.map(op => ({
    id: op.id,
    implementationSha256: op.sha256,
    version: op.version,
  }))
  if (options.operatorLocks !== undefined || options.requireLockedOperators === true) {
    problems.push(...verifyDeclaredOperatorsAgainstLocks(
      pack.manifest.id,
      declaredOperators,
      options.operatorLocks ?? [],
      { requireLockedOperators: options.requireLockedOperators },
    ))
  }

  return {
    contentHash: effective.contentHash,
    declaredOperators,
    packId: pack.manifest.id,
    problems,
  }
}

/**
 * 纯静态官方专病包检查（不依赖 `.git` 元数据，也不启动运行时考卷），
 * 可直接在无 `.git` 的源码副本或 CI 静态门禁中复用。
 */
export function runStaticDiseasePackCheck(options: {
  readonly manifestsDir: string
  readonly packDir: string
  readonly packId: string
  readonly updateOperatorLock?: boolean | undefined
}): {
  readonly contentHash?: string | undefined
  readonly declaredOperators?: readonly OperatorVersionLockRecord[] | undefined
  readonly isNewPack: boolean
  readonly packId: string
  readonly problems: string[]
} {
  const baseline = packBaselineSchema.parse(JSON.parse(readFileSync(join(options.manifestsDir, DISEASE_PACK_BASELINE_FILENAME), 'utf8')))
  const platformVersion = platformVersionSchema.parse(serverPackage.version)
  if (baseline.platformVersion !== platformVersion) {
    throw new Error(`专病包基线适用于平台 ${baseline.platformVersion}，当前平台版本为 ${platformVersion}`)
  }
  const isNewPack = !Object.hasOwn(baseline.packs, options.packId)
  const currentLockFile = readOfficialOperatorLocks(options.manifestsDir)
  const currentPackLocks = currentLockFile.packs[options.packId] ?? []
  const updateOperatorLock = options.updateOperatorLock === true
  const inspection = inspectDiseasePackDirectory(options.packDir, {
    isNewPack,
    knownGuidelineSources: readLockedGuidelineSources(options.manifestsDir),
    operatorLocks: currentPackLocks,
    requireLockedOperators: !updateOperatorLock,
  })
  if (inspection.problems.length === 0 && updateOperatorLock) {
    updateOfficialOperatorLockFile(
      join(options.manifestsDir, OFFICIAL_OPERATOR_LOCK_FILENAME),
      options.packId,
      inspection.declaredOperators ?? [],
    )
  }
  return {
    contentHash: inspection.contentHash,
    declaredOperators: inspection.declaredOperators,
    isNewPack,
    packId: options.packId,
    problems: inspection.problems,
  }
}
async function runExamOverAllPacks() {
  const directory = await mkdtemp(join(tmpdir(), 'clinmesh-disease-pack-check-'))
  const origin = 'http://localhost'
  const demoPassword = randomUUID()
  const runtime = await createClinMeshRuntime({
    authBaseUrl: origin,
    authSecret: randomUUID() + randomUUID(),
    chatCompletionsProvider: {
      completeJson: async () => { throw new Error('专病包考卷不调用模型') },
    },
    cursorSecret: randomUUID() + randomUUID(),
    databasePath: join(directory, 'clinmesh.sqlite'),
    demoPassword,
    migrationMode: 'apply',
    trustedOrigins: [origin],
  })
  try {
    const signIn = await runtime.app.request('/api/auth/sign-in/email', {
      body: JSON.stringify({ email: 'admin@demo.clinmesh.local', password: demoPassword }),
      headers: { 'content-type': 'application/json', origin },
      method: 'POST',
    })
    if (signIn.status !== 200) throw new Error(`管理员登录失败：HTTP ${signIn.status}`)
    const cookie = signIn.headers.get('set-cookie')!.split(';', 1)[0]!
    const response = await runtime.app.request('/api/his/v1/admin/disease-packs/exam/run', {
      body: JSON.stringify({}),
      headers: {
        'content-type': 'application/json',
        cookie,
        'idempotency-key': randomUUID(),
        origin,
        [PRACTITIONER_ROLE_HEADER]: 'practitioner-role-administrator',
      },
      method: 'POST',
    })
    if (response.status !== 200) throw new Error(`考卷运行失败：HTTP ${response.status} ${await response.text()}`)
    return dsapExamRunResponseSchema.parse(await response.json())
  } finally {
    await runtime.close()
    await rm(directory, { recursive: true, force: true })
  }
}

export async function runDiseasePackCheck(
  argv: readonly string[],
  options: {
    readonly manifestsDirectory?: string | undefined
    readonly packsRoot?: string | undefined
    readonly skipExam?: boolean | undefined
  } = {},
) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    args: [...argv],
    options: {
      'update-operator-lock': { default: false, type: 'boolean' },
    },
  })
  const packId = diseasePackSlugSchema.parse(positionals[0])
  const packsRoot = options.packsRoot ?? resolveServerPackageAsset('disease-packs')
  const packDir = join(packsRoot, packId)
  if (!existsSync(join(packDir, 'manifest.json'))) throw new Error(`apps/server/disease-packs/${packId}/manifest.json 不存在`)
  if (!existsSync(join(packDir, 'checksums.json'))) throw new Error(`apps/server/disease-packs/${packId}/checksums.json 不存在`)
  const manifestsDir = options.manifestsDirectory ?? resolve(packsRoot, '../../../data/manifests')
  const staticCheck = runStaticDiseasePackCheck({
    manifestsDir,
    packDir,
    packId,
    updateOperatorLock: values['update-operator-lock'] === true,
  })
  if (staticCheck.problems.length > 0) {
    return {
      exitCode: 1,
      summary: {
        exam: '静态检查未通过，未运行考卷',
        isNewPack: staticCheck.isNewPack,
        packId,
        problems: staticCheck.problems,
      },
    }
  }
  if (options.skipExam === true) {
    return {
      exitCode: 0,
      summary: {
        ...(staticCheck.contentHash === undefined ? {} : { contentHash: staticCheck.contentHash }),
        exam: 'skipped',
        isNewPack: staticCheck.isNewPack,
        packId,
        problems: [],
      },
    }
  }

  const { passed, report } = await runExamOverAllPacks()
  return {
    exitCode: passed ? 0 : 1,
    summary: {
      ...(staticCheck.contentHash === undefined ? {} : { contentHash: staticCheck.contentHash }),
      exam: {
        failedPublicTraps: report.publicTrapRun.caseResults.filter(item => !item.passed).map(item => item.failureReasonZh ?? item.titleZh),
        migrationDiffCount: report.migrationDiffCount,
        migrationDiffDetails: report.migrationDiffDetails.slice(0, 20),
        packRuns: report.packRuns.map(run => ({
          failedCases: run.caseResults.filter(item => !item.passed).map(item => ({
            caseId: item.caseId,
            missedChecks: item.missedChecks,
            reason: item.failureReasonZh,
          })),
          packId: run.packId,
          passRate: run.passRate,
          passed: run.passed,
          status: run.packStatus,
        })),
        passed,
      },
      isNewPack: staticCheck.isNewPack,
      packId,
      problems: [],
    },
  }
}

async function main(): Promise<void> {
  try {
    const result = await runDiseasePackCheck(process.argv.slice(2))
    console.info(JSON.stringify(result.summary, null, 2))
    process.exitCode = result.exitCode
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main()
}
