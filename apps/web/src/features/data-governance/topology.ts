import type {
  ArtifactRemoteConfig,
  ClinMeshAssetManifest,
} from '@clinmesh/contracts/data-foundation'
import { ASSEMBLY_PRESET_DEFINITIONS } from '@clinmesh/contracts/runtime-assembly'
import type {
  AssemblyModuleStatus,
  AssemblyProfileView,
  ClinMeshModuleId,
} from './schemas.ts'

const DEFAULT_ENABLED_MODULE_SET = new Set<ClinMeshModuleId>(
  ASSEMBLY_PRESET_DEFINITIONS['full-hospital'].defaultEnabledModules,
)

/**
 * 判断模块是否为默认必选业务域模块（不含默认关闭、按需启用的可选域模块如 `clinical-proposal`）。
 */
export function isRequiredDomainModule(
  module: Pick<AssemblyModuleStatus, 'id' | 'tier'>,
): boolean {
  return module.tier === 'domain' && DEFAULT_ENABLED_MODULE_SET.has(module.id)
}

export interface ClientToggleOffValidation {
  readonly canDisable: boolean
  readonly targetId: ClinMeshModuleId
  readonly reason?: 'core-module' | 'depended-upon'
  readonly dependentModules: readonly ClinMeshModuleId[]
  readonly dependentChains: readonly (readonly ClinMeshModuleId[])[]
}

export interface ClientToggleOnValidation {
  readonly targetId: ClinMeshModuleId
  readonly missingDependencies: readonly ClinMeshModuleId[]
  readonly transitiveDependencies: readonly ClinMeshModuleId[]
}

export interface AssemblySelectionViolation {
  readonly moduleId: ClinMeshModuleId
  readonly kind: 'core-disabled' | 'required-domain-disabled' | 'unimplemented-module-enabled' | 'missing-dependency'
  readonly missingDependencies?: readonly ClinMeshModuleId[]
}

/**
 * Returns whether a module toggle is locked under the single truthful runtime toggle contract.
 * Core L1 modules and default-preset required domain modules are locked ON; preview modules that are
 * not yet wired into `ModuleHost` or uninstalled plugins are locked OFF; opt-in domain modules not in
 * the default preset (e.g. `clinical-proposal` before preset opt-in) and installed implemented `optional`
 * modules can toggle.
 */
export function isModuleToggleLocked(
  module: Pick<AssemblyModuleStatus, 'id' | 'tier' | 'implementedInModuleHost' | 'installed'>,
): boolean {
  if (module.tier === 'core' || isRequiredDomainModule(module)) {
    return true
  }
  return !module.implementedInModuleHost || module.installed === false
}

export interface RemotePushGuardResult {
  readonly allowed: boolean
  readonly readOnlyRemote: boolean
  readonly visibilityViolation: boolean
  readonly reasons: readonly string[]
}

/**
 * Normalizes `AssemblyProfileView.modules` even if a response omitted the additive `modules` array.
 */
export function resolveAssemblyModules(profile: AssemblyProfileView): readonly AssemblyModuleStatus[] {
  if (profile.modules !== undefined && profile.modules.length > 0) {
    return profile.modules
  }
  const activeSet = new Set<ClinMeshModuleId>(profile.activeModules)
  const bootedSet = new Set<ClinMeshModuleId>(profile.bootedModuleHostModules)
  const desiredSet = new Set<ClinMeshModuleId>(profile.desiredProfile.enabledModules)
  const reverse = new Map<ClinMeshModuleId, ClinMeshModuleId[]>()

  for (const entry of profile.availableModules) {
    for (const dep of entry.dependsOn) {
      const list = reverse.get(dep) ?? []
      list.push(entry.id)
      reverse.set(dep, list)
    }
  }

  return profile.availableModules.map(entry => ({
    ...entry,
    requiredBy: [...(reverse.get(entry.id) ?? [])].toSorted(),
    booted: bootedSet.has(entry.id),
    enabled: desiredSet.has(entry.id),
    pendingRestart: activeSet.has(entry.id) !== desiredSet.has(entry.id),
  }))
}

/**
 * Mirrors server `validateToggleOff()` so the UI immediately blocks unsafe disables
 * and displays the exact dependent chain(s) before hitting `/api/assembly/v1/profile`.
 */
export function evaluateModuleToggleOff(
  modules: readonly AssemblyModuleStatus[],
  enabledIds: readonly ClinMeshModuleId[],
  targetId: ClinMeshModuleId,
): ClientToggleOffValidation {
  const byId = new Map(modules.map(entry => [entry.id, entry] as const))
  const enabledSet = new Set<ClinMeshModuleId>(enabledIds)
  const target = byId.get(targetId)

  if (target?.tier === 'core') {
    return {
      canDisable: false,
      targetId,
      reason: 'core-module',
      dependentModules: [],
      dependentChains: [],
    }
  }

  if (!enabledSet.has(targetId)) {
    return {
      canDisable: true,
      targetId,
      dependentModules: [],
      dependentChains: [],
    }
  }

  const reverseDeps = new Map<ClinMeshModuleId, ClinMeshModuleId[]>()
  for (const id of enabledSet) {
    const mod = byId.get(id)
    if (mod === undefined) continue
    for (const dep of mod.dependsOn) {
      if (!enabledSet.has(dep)) continue
      const list = reverseDeps.get(dep) ?? []
      list.push(id)
      reverseDeps.set(dep, list)
    }
  }
  for (const [key, children] of reverseDeps) {
    reverseDeps.set(key, [...new Set(children)].toSorted())
  }

  const dependentSet = new Set<ClinMeshModuleId>()
  const dependentChains: ClinMeshModuleId[][] = []

  const dfs = (current: ClinMeshModuleId, path: readonly ClinMeshModuleId[]): void => {
    const nextChildren = (reverseDeps.get(current) ?? []).filter(child => !path.includes(child))
    if (nextChildren.length === 0) {
      if (path.length > 1) dependentChains.push([...path])
      return
    }
    for (const child of nextChildren) {
      dependentSet.add(child)
      dfs(child, [...path, child])
    }
  }

  dfs(targetId, [targetId])
  const dependentModules = [...dependentSet].toSorted()

  if (dependentModules.length > 0) {
    return {
      canDisable: false,
      targetId,
      reason: 'depended-upon',
      dependentModules,
      dependentChains,
    }
  }

  return {
    canDisable: true,
    targetId,
    dependentModules: [],
    dependentChains: [],
  }
}

/**
 * Computes direct and transitive disabled prerequisites when toggling a module ON.
 */
export function evaluateModuleToggleOn(
  modules: readonly AssemblyModuleStatus[],
  enabledIds: readonly ClinMeshModuleId[],
  targetId: ClinMeshModuleId,
): ClientToggleOnValidation {
  const byId = new Map(modules.map(entry => [entry.id, entry] as const))
  const enabledSet = new Set<ClinMeshModuleId>(enabledIds)
  const missing = new Set<ClinMeshModuleId>()
  const visited = new Set<ClinMeshModuleId>()

  const walk = (current: ClinMeshModuleId): void => {
    if (visited.has(current)) return
    visited.add(current)
    const mod = byId.get(current)
    if (mod === undefined) return
    for (const dep of mod.dependsOn) {
      if (!enabledSet.has(dep)) missing.add(dep)
      walk(dep)
    }
  }

  walk(targetId)
  const target = byId.get(targetId)
  const directMissing = (target?.dependsOn ?? []).filter(dep => !enabledSet.has(dep))

  return {
    targetId,
    missingDependencies: directMissing,
    transitiveDependencies: [...missing].toSorted(),
  }
}

/**
 * Validates the entire draft enabled module selection before submitting to the server.
 */
export function validateAssemblySelection(
  modules: readonly AssemblyModuleStatus[],
  enabledIds: readonly ClinMeshModuleId[],
): readonly AssemblySelectionViolation[] {
  const enabledSet = new Set<ClinMeshModuleId>(enabledIds)
  const violations: AssemblySelectionViolation[] = []

  for (const mod of modules) {
    if (mod.tier === 'core' && !enabledSet.has(mod.id)) {
      violations.push({ moduleId: mod.id, kind: 'core-disabled' })
      continue
    }
    if (isRequiredDomainModule(mod) && !enabledSet.has(mod.id)) {
      violations.push({ moduleId: mod.id, kind: 'required-domain-disabled' })
      continue
    }
    if (!mod.implementedInModuleHost && enabledSet.has(mod.id)) {
      violations.push({ moduleId: mod.id, kind: 'unimplemented-module-enabled' })
      continue
    }
    if (!enabledSet.has(mod.id)) continue
    const missing = mod.dependsOn.filter(dep => !enabledSet.has(dep))
    if (missing.length > 0) {
      violations.push({
        moduleId: mod.id,
        kind: 'missing-dependency',
        missingDependencies: missing,
      })
    }
  }

  return violations
}

/**
 * Client-side mirror of `assertRemoteVisibilityAllowed()` (Two-Zone Data Compliance Red-Line)
 * plus read-only remote guard for `https-release`.
 */
export function evaluateRemotePushGuard(
  manifest: ClinMeshAssetManifest | undefined,
  remote: ArtifactRemoteConfig | undefined,
): RemotePushGuardResult {
  if (remote === undefined) {
    return { allowed: false, readOnlyRemote: false, visibilityViolation: false, reasons: [] }
  }

  if (remote.kind === 'https-release') {
    return {
      allowed: false,
      readOnlyRemote: true,
      visibilityViolation: false,
      reasons: ['HTTPS Release remotes are read-only pull mirrors and do not accept uploads'],
    }
  }

  if (manifest === undefined) {
    return { allowed: true, readOnlyRemote: false, visibilityViolation: false, reasons: [] }
  }

  const reasons: string[] = []
  if (manifest.origin === 'deidentified-real') {
    reasons.push('asset origin is "deidentified-real" and requires a private remote')
  }
  if (manifest.classification === 'controlled-deidentified') {
    reasons.push('asset classification is "controlled-deidentified" and requires a private remote')
  }
  if (!manifest.license.redistribution) {
    reasons.push(`asset license "${manifest.license.id}" forbids redistribution (redistribution: false)`)
  }

  if (reasons.length > 0 && remote.visibility !== 'private') {
    return {
      allowed: false,
      readOnlyRemote: false,
      visibilityViolation: true,
      reasons,
    }
  }

  return {
    allowed: true,
    readOnlyRemote: false,
    visibilityViolation: false,
    reasons: [],
  }
}
