import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  hospitalBaselineConfigSchema,
  type HospitalBaselineConfig,
  type HospitalGeneralLabPanel,
} from '@clinmesh/contracts/disease-pack'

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

let cachedHospitalBaselineConfig: HospitalBaselineConfig | undefined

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
