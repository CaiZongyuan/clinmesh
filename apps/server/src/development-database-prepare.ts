import { existsSync } from 'node:fs'
import { lstat, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { defaultGuidelineDatabasePath, readServerStartupConfig } from './config.ts'
import { runDatabaseCli } from './database-cli.ts'
import { runReferenceDatabaseCli } from './reference-database-cli.ts'
import type { DrgReferenceSyncOptions, DrgReferenceSyncResult } from './drg-reference-sync.ts'
import type { GuidelinePrepareOptions } from './guideline-prepare.ts'
import { referenceDatabaseIsReady } from './reference-readiness.ts'
import { ReferenceSourceUnreachable } from './infrastructure/reference-data/source-connectivity.ts'
import { isServerDevelopmentMode } from './kernel/deployment-policy.ts'

const referenceLockReleaseSchema = z.object({
  compositeRelease: z.object({ releaseId: z.string().min(1) }),
})

export async function prepareDevelopmentDatabases(input: {
  busyTimeoutMs?: number
  databasePath: string
  referenceDatabasePath?: string
}) {
  const busyTimeoutMs = String(input.busyTimeoutMs ?? 5_000)
  const operational = await runDatabaseCli([
    'migrate',
    '--database', resolve(input.databasePath),
    '--busy-timeout-ms', busyTimeoutMs,
  ], {})
  const reference = input.referenceDatabasePath === undefined
    ? null
    : await runReferenceDatabaseCli([
        'migrate',
        '--database', resolve(input.referenceDatabasePath),
        '--busy-timeout-ms', busyTimeoutMs,
      ])
  return { operational, reference }
}

export async function prepareDevelopmentDrgRules(input: {
  inputRoot: string
  repositoryRoot: string
  referenceReleaseId?: string
  offlineLockPath?: string
  sourceLockPath?: string
  outputDirectory?: string
  reviewPath?: string
}) {
  const { inspectDrgRulesSourceInputs, runDrgRulesPrepare } = await import('./drg-rules-prepare.ts')
  const inspected = await inspectDrgRulesSourceInputs({
    inputRoot: input.inputRoot,
    ...(input.sourceLockPath === undefined ? {} : { sourceLockPath: input.sourceLockPath }),
    ...(input.offlineLockPath === undefined ? {} : { offlineLockPath: input.offlineLockPath }),
  })
  if (!inspected.available) {
    if (input.outputDirectory !== undefined) {
      throw new Error(`Configured DRG rules directory cannot be prepared because offline inventory lacks required inputs for ${inspected.source.releaseId}`)
    }
    return {
      status: 'skipped' as const,
      reason: 'source-inputs-absent' as const,
      releaseId: inspected.source.releaseId,
      outputDirectory: null,
      reviewPath: null,
    }
  }
  const outputDirectory = resolve(input.outputDirectory ?? join(input.repositoryRoot, '.data/drg-rules', inspected.source.releaseId))
  const defaultReviewPath = join(input.repositoryRoot, 'apps/server/config/drg/pci-demo-review.json')
  const reviewPath = input.reviewPath !== undefined
    ? resolve(input.reviewPath)
    : input.outputDirectory === undefined && existsSync(defaultReviewPath)
      ? resolve(defaultReviewPath)
      : null
  const referenceLockPath = join(input.repositoryRoot, 'data/manifests/reference-data.lock.json')
  const effectiveReferenceReleaseId = reviewPath === null
    ? undefined
    : input.referenceReleaseId
      ?? (existsSync(referenceLockPath)
        ? referenceLockReleaseSchema.parse(JSON.parse(await readFile(referenceLockPath, 'utf8'))).compositeRelease.releaseId
        : undefined)
  const prepared = await runDrgRulesPrepare({
    inputRoot: input.inputRoot,
    outputDirectory,
    sourceLockPath: inspected.sourceLockPath,
    offlineLockPath: inspected.offlineLockPath,
    ...(reviewPath === null
      ? {}
      : {
          review: {
            reviewPath,
            referenceReleaseId: effectiveReferenceReleaseId,
          },
        }),
  })
  if (reviewPath !== null) {
    const noticeSourcePath = join(dirname(reviewPath), 'NOTICE.md')
    if (existsSync(noticeSourcePath)) {
      const sourceStat = await lstat(noticeSourcePath)
      if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) {
        throw new Error('DRG rules NOTICE.md source must be a regular file')
      }
      const noticeContent = await readFile(noticeSourcePath, 'utf8')
      const targetNoticePath = join(prepared.outputDirectory, 'NOTICE.md')
      const existingNotice = await lstat(targetNoticePath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null
        throw error
      })
      if (existingNotice !== null && (!existingNotice.isFile() || existingNotice.isSymbolicLink())) {
        throw new Error('DRG rules target NOTICE.md must be a regular file')
      }
      const currentNotice = existingNotice === null ? null : await readFile(targetNoticePath, 'utf8')
      if (currentNotice !== noticeContent) await writeFile(targetNoticePath, noticeContent, 'utf8')
    }
  }
  return { ...prepared, reviewPath }
}

export async function prepareDevelopmentEnvironment(input: {
  allowOffline?: boolean
  busyTimeoutMs?: number
  databasePath: string
  migrationsOnly?: boolean
  referenceDatabasePath?: string
  referenceReleaseId?: string
  repositoryRoot?: string
  drgReference?: Pick<DrgReferenceSyncOptions, 'lockPath' | 'distributionPath' | 'installDirectory'>
  drgRules?: {
    outputDirectory?: string
    reviewPath?: string
    sourceLockPath?: string
  }
  guidelineDatabasePath?: string
  guidelineReference?: Pick<GuidelinePrepareOptions, 'lockPath' | 'inputRoot' | 'installDirectory' | 'deploymentPolicy' | 'allowNonCommercial' | 'allowLocalEvaluation'>
  onProgress?: (line: string) => void
}) {
  const repositoryRoot = resolve(input.repositoryRoot ?? join(import.meta.dirname, '../../..'))
  const result = await prepareDevelopmentDatabases(input)
  if (input.migrationsOnly === true) return { ...result, drgRules: null }
  const guidelineTask = reportSource(input, '指南资料', async onProgress => {
    const { runGuidelinePrepare } = await import('./guideline-prepare.ts')
    await runGuidelinePrepare({
      ...input.guidelineReference,
      allowOffline: input.allowOffline === true,
      databasePath: resolve(input.guidelineDatabasePath ?? defaultGuidelineDatabasePath),
      onProgress,
    })
  })
  const referenceAndDrgTask = input.referenceDatabasePath === undefined
    ? (async () => {
        input.onProgress?.('未配置参考目录数据库，已跳过参考目录同步。')
        input.onProgress?.('DRG 资料同步需要独立参考目录数据库，已跳过。')
        return null
      })()
    : (async () => {
        const databasePath = resolve(input.referenceDatabasePath!)
        let drgSync: DrgReferenceSyncResult | undefined
        if (!referenceDatabaseIsReady(databasePath, repositoryRoot, input.referenceReleaseId)) {
          const reference = await import('./reference-sync.ts')
          const sync = input.allowOffline === true ? reference.runDevelopmentReferenceSync : reference.runReferenceSync
          drgSync = (await reportSource<{ drg: DrgReferenceSyncResult | undefined }>(input, '参考目录数据库', onProgress => sync({
            checkOnly: false,
            databasePath,
            lockPath: join(repositoryRoot, 'data/manifests/reference-data.lock.json'),
            repositoryRoot,
            ...(input.drgReference === undefined ? {} : { drgReference: input.drgReference }),
            onProgress,
          })))?.drg
        } else {
          input.onProgress?.('参考目录数据库已就绪。')
        }
        if (drgSync === undefined) {
          const { runDrgReferenceSync } = await import('./drg-reference-sync.ts')
          drgSync = await reportSource(input, 'DRG 参考资料', onProgress => runDrgReferenceSync({
            ...input.drgReference, databasePath, repositoryRoot, onProgress, allowOffline: input.allowOffline === true,
          }))
        } else {
          input.onProgress?.('DRG 参考资料已就绪。')
        }
        if (drgSync === undefined) return null
        return prepareDevelopmentDrgRules({
          inputRoot: drgSync.inputRoot,
          repositoryRoot,
          ...(input.referenceReleaseId === undefined ? {} : { referenceReleaseId: input.referenceReleaseId }),
          ...(input.drgReference?.lockPath === undefined ? {} : { offlineLockPath: input.drgReference.lockPath }),
          ...input.drgRules,
        })
      })()
  const [guidelineOutcome, drgOutcome] = await Promise.allSettled([guidelineTask, referenceAndDrgTask])
  if (guidelineOutcome.status === 'rejected' && drgOutcome.status === 'rejected') {
    throw new AggregateError(
      [guidelineOutcome.reason, drgOutcome.reason],
      'Development environment preparation failed for both guidelines and reference/DRG data',
    )
  }
  if (guidelineOutcome.status === 'rejected') throw guidelineOutcome.reason
  if (drgOutcome.status === 'rejected') throw drgOutcome.reason
  return { ...result, drgRules: drgOutcome.value }
}

async function reportSource<T>(
  input: { allowOffline?: boolean; onProgress?: (line: string) => void },
  label: string,
  prepare: (onProgress: (line: string) => void) => Promise<T>,
): Promise<T | undefined> {
  const progress: string[] = []
  try {
    const result = await prepare(line => {
      if (input.allowOffline === true) progress.push(line)
      else input.onProgress?.(line)
    })
    for (const line of progress) input.onProgress?.(line)
    input.onProgress?.(`${label}已就绪。`)
    return result
  } catch (error) {
    if (input.allowOffline === true && error instanceof ReferenceSourceUnreachable) {
      input.onProgress?.(`未找到可用本地${label}，且无法连接资料源，已跳过。`)
      return undefined
    }
    for (const line of progress) input.onProgress?.(line)
    throw error
  }
}

const entrypoint = process.argv[1]
if (entrypoint !== undefined && resolve(entrypoint) === fileURLToPath(import.meta.url)) {
  const { config, environment } = readServerStartupConfig(process.env)
  const result = await prepareDevelopmentEnvironment({
    allowOffline: isServerDevelopmentMode(environment.NODE_ENV),
    busyTimeoutMs: Number(environment.CLINMESH_BUSY_TIMEOUT_MS ?? '5000'),
    databasePath: config.databasePath,
    migrationsOnly: process.argv.includes('--migrations-only'),
    guidelineDatabasePath: config.guidelineDatabasePath,
    guidelineReference: {
      deploymentPolicy: config.guidelineDeploymentPolicy,
      allowNonCommercial: config.guidelineNonCommercialUse,
      allowLocalEvaluation: config.guidelineLocalEvaluation,
    },
    ...(config.drgRulesDirectory === undefined
      ? {}
      : { drgRules: { outputDirectory: config.drgRulesDirectory, reviewPath: config.drgRulesReviewPath! } }),
    ...(config.referenceDatabasePath === undefined
      ? {}
      : { referenceDatabasePath: config.referenceDatabasePath }),
    ...(config.referenceReleaseId === undefined ? {} : { referenceReleaseId: config.referenceReleaseId }),
    onProgress: line => process.stderr.write(`${line}\n`),
  })
  console.info(JSON.stringify(result))
}
