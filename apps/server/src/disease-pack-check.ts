import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { diseasePackSlugSchema } from '@clinmesh/contracts/disease-pack'
import { dsapExamRunResponseSchema } from '@clinmesh/contracts/disease-pack-exam'
import { PRACTITIONER_ROLE_HEADER } from '@clinmesh/contracts/his'
import { DiseasePackRegistry, resolveServerPackageAsset } from './modules/clinical-evidence/index.ts'
import { createClinMeshRuntime } from './runtime.ts'

const lockedGuidelineSourcesSchema = z.object({
  sources: z.array(z.object({ source: z.object({ id: z.string(), sha256: z.string() }) })),
})
const platformVersionSchema = z.string().min(1)
const packBaselineSchema = z.strictObject({
  platformVersion: platformVersionSchema,
  packs: z.record(diseasePackSlugSchema, z.string().regex(/^[a-f0-9]{64}$/)),
})

function readPlatformVersion(): string {
  if (typeof __CLINMESH_PLATFORM_VERSION__ !== 'undefined') return __CLINMESH_PLATFORM_VERSION__
  const packageJson = z.object({ version: platformVersionSchema })
  return packageJson.parse(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))).version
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

/** Static authoring checks that the runtime loader does not enforce: draft-only shipping and citation provenance. */
export function inspectDiseasePackDirectory(
  packDir: string,
  options: { isNewPack: boolean; knownGuidelineSources: ReadonlyMap<string, ReadonlySet<string>> },
): { contentHash?: string; packId: string; problems: string[] } {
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
  return { contentHash: effective.contentHash, packId: pack.manifest.id, problems }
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

export async function runDiseasePackCheck(argv: readonly string[], options: {
  packsRoot?: string
  manifestsDirectory?: string
} = {}) {
  const { positionals } = parseArgs({ allowPositionals: true, args: [...argv] })
  const packId = diseasePackSlugSchema.parse(positionals[0])
  const packsRoot = options.packsRoot ?? resolveServerPackageAsset('disease-packs')
  const packDir = join(packsRoot, packId)
  if (!existsSync(join(packDir, 'manifest.json'))) throw new Error(`apps/server/disease-packs/${packId}/manifest.json 不存在`)
  if (!existsSync(join(packDir, 'checksums.json'))) throw new Error(`apps/server/disease-packs/${packId}/checksums.json 不存在`)
  const manifests = options.manifestsDirectory ?? resolve(packsRoot, '../../../data/manifests')
  const baseline = packBaselineSchema.parse(JSON.parse(readFileSync(join(manifests, 'disease-pack-baseline.json'), 'utf8')))
  const platformVersion = readPlatformVersion()
  if (baseline.platformVersion !== platformVersion) {
    throw new Error(`专病包基线适用于平台 ${baseline.platformVersion}，当前平台版本为 ${platformVersion}`)
  }
  const isNewPack = !Object.hasOwn(baseline.packs, packId)
  const inspection = inspectDiseasePackDirectory(packDir, {
    isNewPack,
    knownGuidelineSources: readLockedGuidelineSources(manifests),
  })
  if (inspection.problems.length > 0) {
    return { exitCode: 1, summary: { exam: '静态检查未通过，未运行考卷', isNewPack, packId, problems: inspection.problems } }
  }

  const { passed, report } = await runExamOverAllPacks()
  return {
    exitCode: passed ? 0 : 1,
    summary: {
      ...(inspection.contentHash === undefined ? {} : { contentHash: inspection.contentHash }),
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
      isNewPack,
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
