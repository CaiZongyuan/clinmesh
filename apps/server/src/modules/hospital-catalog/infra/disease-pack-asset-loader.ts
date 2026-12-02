import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  hospitalBaselineConfigSchema,
  type EffectiveDiseasePack,
  type HospitalBaselineConfig,
  type HospitalGeneralLabPanel,
} from '@clinmesh/contracts/disease-pack'
import {
  DEFAULT_PUBLIC_DISEASE_PACK_LAYER,
  DiseasePackValidationError,
  mergeThreeLayerPack,
  scanPackFilesForExecutableCode,
  validateAndParseDiseasePack,
  type PackSourceFileInput,
} from '@clinmesh/core/disease-pack'
import { z } from 'zod'

export interface DiseasePackRegistryReader {
  listEffective(): readonly EffectiveDiseasePack[]
}

const SPLIT_PACK_FILES = [
  'triggers.json',
  'stages.json',
  'readiness.json',
  'clinical.json',
  'exam-suite.json',
  'recognition-card.json',
  'vocabulary.json',
  'knowledge.json',
] as const

/**
 * 从当前模块目录向上查找 `@clinmesh/server` 包内资产（兼容 `src/modules/<id>/infra`、
 * 打包后的 `dist/` 以及任意工作目录）。
 */
export function resolveServerPackageAsset(
  relativePath: string,
  moduleDir = import.meta.dirname,
): string {
  let current = resolve(moduleDir)
  for (let depth = 0; depth < 7; depth += 1) {
    const candidate = join(current, relativePath)
    if (existsSync(candidate)) return candidate
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  const cwdDirect = resolve(process.cwd(), relativePath)
  if (existsSync(cwdDirect)) return cwdDirect
  const cwdServer = resolve(process.cwd(), 'apps/server', relativePath)
  if (existsSync(cwdServer)) return cwdServer
  return resolve(moduleDir, '../../../..', relativePath)
}

function parsePackJsonObject(content: string, filename: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch (error) {
    throw new DiseasePackValidationError(
      'PACK_SCHEMA_INVALID',
      `${filename} contains invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const checked = z.record(z.string(), z.unknown()).safeParse(parsed)
  if (!checked.success) {
    throw new DiseasePackValidationError('PACK_SCHEMA_INVALID', `${filename} must be a JSON object`)
  }
  return checked.data
}

function loadEffectiveDiseasePackFromDir(dirPath: string): EffectiveDiseasePack {
  const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  const files: PackSourceFileInput[] = []
  for (const entry of entries) {
    if (entry.isDirectory()) {
      throw new DiseasePackValidationError(
        'PACK_CODE_FORBIDDEN',
        `Disease pack directory must remain flat JSON data; unexpected subdirectory ${entry.name}`,
      )
    }
    if (entry.isFile()) {
      files.push({
        content: readFileSync(join(dirPath, entry.name), 'utf8'),
        filename: entry.name,
      })
    }
  }
  scanPackFilesForExecutableCode(files)

  const byName = new Map(files.map(file => [file.filename, file.content]))
  let rawPack: Record<string, unknown>
  const singleFile = byName.get('pack.json')
  if (singleFile !== undefined) {
    rawPack = parsePackJsonObject(singleFile, 'pack.json')
  } else {
    const manifestRaw = byName.get('manifest.json')
    if (manifestRaw === undefined) {
      throw new DiseasePackValidationError('PACK_SCHEMA_INVALID', `Missing manifest.json in pack directory ${dirPath}`)
    }
    const parsedManifest = parsePackJsonObject(manifestRaw, 'manifest.json')
    rawPack = 'manifest' in parsedManifest ? { ...parsedManifest } : { manifest: parsedManifest }
    for (const fileName of SPLIT_PACK_FILES) {
      const content = byName.get(fileName)
      if (content === undefined) continue
      Object.assign(rawPack, parsePackJsonObject(content, fileName))
    }
  }

  const overlayRaw = byName.has('hospital-overlay.json')
    ? parsePackJsonObject(byName.get('hospital-overlay.json')!, 'hospital-overlay.json')
    : byName.has('overlay.json')
      ? parsePackJsonObject(byName.get('overlay.json')!, 'overlay.json')
      : undefined

  const parsed = validateAndParseDiseasePack(rawPack, { files })
  return mergeThreeLayerPack({
    diseasePack: parsed,
    ...(overlayRaw === undefined ? {} : { hospitalOverlay: overlayRaw }),
    publicLayer: DEFAULT_PUBLIC_DISEASE_PACK_LAYER,
  })
}

let cachedEffectiveDiseasePacks: readonly EffectiveDiseasePack[] | undefined
let cachedHospitalBaselineConfig: HospitalBaselineConfig | undefined

export function loadDefaultEffectiveDiseasePacks(): readonly EffectiveDiseasePack[] {
  if (cachedEffectiveDiseasePacks !== undefined) {
    return cachedEffectiveDiseasePacks
  }
  const packsRoot = resolveServerPackageAsset('disease-packs')
  if (!existsSync(packsRoot)) {
    cachedEffectiveDiseasePacks = []
    return cachedEffectiveDiseasePacks
  }
  const dirs = readdirSync(packsRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(entry => join(packsRoot, entry.name))
  const loaded = dirs.map(loadEffectiveDiseasePackFromDir)
  cachedEffectiveDiseasePacks = Object.freeze(loaded)
  return cachedEffectiveDiseasePacks
}

const defaultDiseasePackRegistryReader: DiseasePackRegistryReader = {
  listEffective: () => loadDefaultEffectiveDiseasePacks(),
}

export function getDefaultDiseasePackRegistryReader(): DiseasePackRegistryReader {
  return defaultDiseasePackRegistryReader
}

export function loadHospitalBaselineConfig(configPath?: string): HospitalBaselineConfig {
  if (configPath === undefined && cachedHospitalBaselineConfig !== undefined) {
    return cachedHospitalBaselineConfig
  }
  const targetPath = configPath ?? resolveServerPackageAsset('hospital-overlays/clinmesh-hospital.json')
  if (!existsSync(targetPath)) {
    throw new Error(`Missing hospital baseline config: ${targetPath}`)
  }
  const parsed = hospitalBaselineConfigSchema.parse(JSON.parse(readFileSync(targetPath, 'utf8')))
  if (configPath === undefined) {
    cachedHospitalBaselineConfig = parsed
  }
  return parsed
}

export function listHospitalGeneralLabPanels(configPath?: string): readonly HospitalGeneralLabPanel[] {
  return loadHospitalBaselineConfig(configPath).generalLabPanels
}
