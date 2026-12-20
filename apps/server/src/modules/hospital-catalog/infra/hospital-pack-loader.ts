import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  isSafeRelativePosixPath,
  safeSingleSegmentIdSchema,
} from '@clinmesh/contracts/data-foundation'
import {
  compileHospitalPack,
  type CompiledHospitalPack,
  type HospitalPackExternalFiles,
} from '../domain/hospital-pack-compiler.ts'
import { validateHospitalConfigurationPack } from '../domain/hospital-pack-schema.ts'

export function resolveRepoRoot(startDirectory = dirname(fileURLToPath(import.meta.url))): string {
  let directory = resolve(startDirectory)
  while (true) {
    if (existsSync(join(directory, 'pnpm-workspace.yaml'))) {
      return directory
    }
    const parent = dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  return resolve(process.cwd())
}

export const DEFAULT_HOSPITAL_PACK_ID = 'cn-renhe-general'

export function defaultHospitalPacksRootDir(repoRoot?: string): string {
  if (repoRoot !== undefined) return join(repoRoot, 'data', 'hospital-packs')
  const moduleDir = dirname(fileURLToPath(import.meta.url))
  for (const directory of [moduleDir, dirname(moduleDir)]) {
    const shipped = join(directory, 'data', 'hospital-packs')
    if (existsSync(shipped)) return shipped
  }
  return join(resolveRepoRoot(), 'data', 'hospital-packs')
}

export function resolveHospitalPackDir(
  packId: string,
  repoRoot?: string,
): string {
  const safePackId = safeSingleSegmentIdSchema.parse(packId)
  return join(defaultHospitalPacksRootDir(repoRoot), safePackId)
}

export function defaultHospitalPackDir(
  packId = DEFAULT_HOSPITAL_PACK_ID,
  repoRoot?: string,
): string {
  return resolveHospitalPackDir(packId, repoRoot)
}

function resolvePackSubfile(packDir: string, relativePosixPath: string): string {
  if (!isSafeRelativePosixPath(relativePosixPath)) {
    throw new Error(`HOSPITAL_PACK_UNSAFE_SUBFILE: unsafe path "${relativePosixPath}"`)
  }
  const absPackDir = resolve(packDir)
  const target = resolve(absPackDir, ...relativePosixPath.split('/'))
  const rel = relative(absPackDir, target)
  if (rel.length === 0 || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`HOSPITAL_PACK_UNSAFE_SUBFILE: path "${relativePosixPath}" escapes pack directory`)
  }
  return target
}

function readJsonFile(filePath: string): unknown {
  return JSON.parse(readFileSync(filePath, 'utf8')) as unknown
}

export function loadHospitalPackFromDir(packDirInput: string): CompiledHospitalPack {
  const packDir = resolve(packDirInput)
  const packFilePath = join(packDir, 'pack.json')
  if (!existsSync(packFilePath)) {
    throw new Error(`HOSPITAL_PACK_NOT_FOUND: missing pack.json in "${packDir}"`)
  }

  const rawPack = readJsonFile(packFilePath)
  const validated = validateHospitalConfigurationPack(rawPack)

  const externalFiles: {
    cardiovascularMaterials?: unknown
    medicationPackageInserts?: unknown
  } = {}

  const cvFile = validated.catalog.inpatientSurgery.cardiovascularMaterialsFile
  if (cvFile !== undefined) {
    externalFiles.cardiovascularMaterials = readJsonFile(resolvePackSubfile(packDir, cvFile))
  }

  const insertsFile = validated.catalog.medicationPackageInsertsFile
  if (insertsFile !== undefined) {
    externalFiles.medicationPackageInserts = readJsonFile(resolvePackSubfile(packDir, insertsFile))
  }

  return compileHospitalPack(rawPack, externalFiles as HospitalPackExternalFiles)
}

const cachedPacksById = new Map<string, CompiledHospitalPack>()

export function getDefaultCompiledHospitalPack(packId = DEFAULT_HOSPITAL_PACK_ID): CompiledHospitalPack {
  let cached = cachedPacksById.get(packId)
  if (cached === undefined) {
    cached = loadHospitalPackFromDir(resolveHospitalPackDir(packId))
    cachedPacksById.set(packId, cached)
  }
  return cached
}
