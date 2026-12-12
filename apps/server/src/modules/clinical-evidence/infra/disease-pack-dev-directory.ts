import { constants, closeSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, type BigIntStats } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { adminDiseasePackDevReloadInputSchema, DISEASE_PACK_ARCHIVE_LIMITS } from '@clinmesh/contracts/disease-pack'
import { DiseasePackValidationError } from '@clinmesh/core/disease-pack'
import { assembleDiseasePackArtifact } from './disease-pack-artifact-reader.ts'
import { DiseasePackRuntimeError } from '../domain/errors.ts'

const relativeDirectorySchema = z.string().min(1).refine(path => !isAbsolute(path) && !path.includes('\\')
  && path.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..' && !segment.includes(':')), '必须是根目录内的规范相对目录')
export const diseasePackDevDirectoriesSchema = z.strictObject({
  root: z.string().min(1),
  directories: z.record(adminDiseasePackDevReloadInputSchema.shape.directoryKey, relativeDirectorySchema).refine(entries => Object.keys(entries).length > 0),
})
export type DiseasePackDevDirectories = z.infer<typeof diseasePackDevDirectoriesSchema>

export function readDiseasePackDevDirectories(environment: NodeJS.ProcessEnv, startDirectory = process.cwd()): DiseasePackDevDirectories | undefined {
  const raw = environment.CLINMESH_DISEASE_PACK_DEV_DIRECTORIES
  if (raw === undefined) return undefined
  const config = diseasePackDevDirectoriesSchema.parse(JSON.parse(raw))
  return { ...config, root: resolve(startDirectory, config.root) }
}

function rejected(): never {
  throw new DiseasePackValidationError('PACK_ARCHIVE_REJECTED', '开发目录不是安全、稳定的制品快照；请完成构建后重载', 422)
}
function contained(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

function sameMetadata(actual: BigIntStats, expected: BigIntStats): boolean {
  return (['dev', 'ino', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs'] as const).every(key => actual[key] === expected[key])
}

export function pinDiseasePackDevDirectories(input: DiseasePackDevDirectories) {
  const config = diseasePackDevDirectoriesSchema.parse(input)
  const root = resolve(config.root)
  if (!lstatSync(root).isDirectory()) rejected()
  return { root, rootRealPath: realpathSync(root), directories: config.directories }
}

export function readDiseasePackDevSnapshot(config: ReturnType<typeof pinDiseasePackDevDirectories>, key: string) {
  if (!Object.hasOwn(config.directories, key)) throw new DiseasePackRuntimeError('PACK_DIR_NOT_ALLOWED', '开发目录逻辑键未登记', 400)
  const { root, rootRealPath } = config
  const directory = resolve(root, config.directories[key]!)
  if (!contained(root, directory) || directory === root) throw new DiseasePackRuntimeError('PACK_DIR_NOT_ALLOWED', '开发目录超出登记范围', 400)
  try {
    if (realpathSync(root) !== rootRealPath) rejected()
    const assertPath = (path: string) => {
      let current = root
      for (const part of ['', ...relative(root, path).split(sep).filter(Boolean)]) {
        current = join(current, part)
        const stat = lstatSync(current)
        if (stat.isSymbolicLink() || !contained(rootRealPath, realpathSync(current))) rejected()
      }
      if (realpathSync(root) !== rootRealPath) rejected()
    }
    const inventory = () => {
      assertPath(directory)
      const entries = new Map<string, BigIntStats>()
      let total = 0
      let fileCount = 0
      const walk = (path: string) => {
        if (relative(directory, path).length > 256 || entries.size >= DISEASE_PACK_ARCHIVE_LIMITS.maxFileCount * 256) rejected()
        assertPath(path)
        const stat = lstatSync(path, { bigint: true })
        if (stat.isSymbolicLink()) rejected()
        if (stat.isDirectory()) {
          entries.set(path, stat)
          for (const name of readdirSync(path).sort()) {
            if (name.includes('\\') || name === '.' || name === '..') rejected()
            walk(join(path, name))
          }
        } else {
          if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(DISEASE_PACK_ARCHIVE_LIMITS.maxSingleFileBytes)) rejected()
          total += Number(stat.size)
          fileCount += 1
          if (fileCount > DISEASE_PACK_ARCHIVE_LIMITS.maxFileCount || total > DISEASE_PACK_ARCHIVE_LIMITS.maxTotalUncompressedBytes) rejected()
          entries.set(path, stat)
        }
      }
      walk(directory)
      return entries
    }
    const before = inventory()
    const files = new Map<string, Uint8Array>()
    for (const [path, expected] of before) {
      if (expected.isDirectory()) continue
      assertPath(path)
      const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        if (!sameMetadata(fstatSync(descriptor, { bigint: true }), expected)) rejected()
        assertPath(path)
        const buffer = Buffer.alloc(Number(expected.size) + 1)
        let size = 0
        while (size < buffer.length) {
          const read = readSync(descriptor, buffer, size, buffer.length - size, null)
          if (read === 0) break
          size += read
        }
        if (size !== Number(expected.size) || !sameMetadata(fstatSync(descriptor, { bigint: true }), expected)) rejected()
        files.set(relative(directory, path).split(sep).join('/'), buffer.subarray(0, size))
      } finally { closeSync(descriptor) }
    }
    const after = inventory()
    if (!isDeepStrictEqual([...after.keys()], [...before.keys()]) || [...before].some(([path, stat]) => !sameMetadata(after.get(path)!, stat))) rejected()
    return assembleDiseasePackArtifact(files)
  } catch (error) {
    if (error instanceof DiseasePackValidationError || error instanceof DiseasePackRuntimeError) throw error
    rejected()
  }
}
