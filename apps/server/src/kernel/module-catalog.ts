import {
  worldModeSchema,
  type CapabilityScope,
  type DeploymentPolicyKey,
  type WorldMode,
} from '@clinmesh/contracts/runtime-assembly'
import { z } from 'zod'

export type ModuleLayer = 1 | 2 | 3 | 4
export type ModuleTier = 'core' | 'domain' | 'optional'
export const moduleWorldSchema = worldModeSchema
export type ModuleWorld = WorldMode

export interface ClinMeshModuleCatalogEntry<TId extends string = string> {
  readonly id: TId
  readonly layer: ModuleLayer
  readonly tier: ModuleTier
  readonly worlds: readonly ModuleWorld[]
  readonly disabledRoutePrefixes: readonly string[]
  readonly experimental?: true
  readonly requiredDeploymentPolicies?: readonly DeploymentPolicyKey[]
}

const CLINMESH_MODULE_CATALOG_ENTRIES = [
  {
    id: 'identity',
    layer: 1,
    tier: 'core',
    worlds: ['sandbox', 'live'],
    disabledRoutePrefixes: [],
  },
  {
    id: 'hospital-catalog',
    layer: 1,
    tier: 'core',
    worlds: ['sandbox', 'live'],
    disabledRoutePrefixes: [],
  },
  {
    id: 'data-governance',
    layer: 1,
    tier: 'core',
    worlds: ['sandbox', 'live'],
    disabledRoutePrefixes: [],
  },
  {
    id: 'clinical-evidence',
    layer: 2,
    tier: 'domain',
    worlds: ['sandbox', 'live'],
    disabledRoutePrefixes: [],
  },
  {
    id: 'cds',
    layer: 2,
    tier: 'domain',
    worlds: ['sandbox', 'live'],
    disabledRoutePrefixes: [],
  },
  {
    id: 'diagnostics',
    layer: 2,
    tier: 'domain',
    worlds: ['sandbox', 'live'],
    disabledRoutePrefixes: [],
  },
  {
    id: 'pharmacy',
    layer: 2,
    tier: 'domain',
    worlds: ['sandbox', 'live'],
    disabledRoutePrefixes: [],
  },
  {
    id: 'billing',
    layer: 2,
    tier: 'domain',
    worlds: ['sandbox', 'live'],
    disabledRoutePrefixes: [],
  },
  {
    id: 'drg-cn',
    layer: 2,
    tier: 'optional',
    worlds: ['sandbox', 'live'],
    disabledRoutePrefixes: ['/api/his/v1/inpatient/admissions/:admissionId/drg/*'],
  },
  {
    id: 'remote-distribution',
    layer: 2,
    tier: 'optional',
    worlds: ['sandbox', 'live'],
    disabledRoutePrefixes: ['/api/data/v1/remotes'],
  },
  {
    id: 'outpatient',
    layer: 2,
    tier: 'domain',
    worlds: ['sandbox', 'live'],
    disabledRoutePrefixes: [],
  },
  {
    id: 'inpatient',
    layer: 2,
    tier: 'domain',
    worlds: ['sandbox', 'live'],
    disabledRoutePrefixes: [],
  },
  {
    id: 'case-simulation',
    layer: 3,
    tier: 'domain',
    worlds: ['sandbox'],
    disabledRoutePrefixes: [],
  },
  {
    id: 'agent-runtime',
    layer: 4,
    tier: 'domain',
    worlds: ['sandbox', 'live'],
    disabledRoutePrefixes: [],
  },
  {
    id: 'voice',
    layer: 4,
    tier: 'optional',
    worlds: ['sandbox', 'live'],
    disabledRoutePrefixes: ['/api/voice/*'],
  },
  {
    id: 'fhir-interop',
    layer: 4,
    tier: 'optional',
    worlds: ['sandbox', 'live'],
    disabledRoutePrefixes: ['/fhir/R5/*'],
  },
  {
    id: 'collaboration-canvas',
    layer: 4,
    tier: 'optional',
    worlds: ['sandbox', 'live'],
    disabledRoutePrefixes: ['/api/open-artifact'],
    requiredDeploymentPolicies: ['plugin-write-business-db'],
  },
  {
    id: 'imaging-viewer',
    layer: 4,
    tier: 'optional',
    worlds: ['sandbox', 'live'],
    disabledRoutePrefixes: [],
  },
  {
    id: 'lakehouse',
    layer: 4,
    tier: 'optional',
    worlds: ['sandbox', 'live'],
    disabledRoutePrefixes: ['/api/data/v1/lakehouse/*'],
  },
  {
    id: 'agent-mirage',
    layer: 4,
    tier: 'optional',
    worlds: ['sandbox'],
    disabledRoutePrefixes: ['/api/agent/mirage/*'],
    experimental: true,
  },
] as const satisfies readonly ClinMeshModuleCatalogEntry[]

export type ClinMeshModuleId = (typeof CLINMESH_MODULE_CATALOG_ENTRIES)[number]['id']
export type ClinMeshModuleCatalogItem = ClinMeshModuleCatalogEntry<ClinMeshModuleId>

export const CLINMESH_MODULE_CATALOG: readonly ClinMeshModuleCatalogItem[] = CLINMESH_MODULE_CATALOG_ENTRIES

const [FIRST_MODULE_ENTRY, ...REST_MODULE_ENTRIES] = CLINMESH_MODULE_CATALOG_ENTRIES

export const CLINMESH_MODULE_IDS: readonly [ClinMeshModuleId, ...ClinMeshModuleId[]] = [
  FIRST_MODULE_ENTRY.id,
  ...REST_MODULE_ENTRIES.map(entry => entry.id),
]

export const clinMeshModuleIdSchema = z.enum(CLINMESH_MODULE_IDS)

const MODULE_ID_SET = new Set<string>(CLINMESH_MODULE_IDS)

export function isClinMeshModuleId(value: string): value is ClinMeshModuleId {
  return MODULE_ID_SET.has(value)
}

export type OptionalPluginModuleId = Extract<
  (typeof CLINMESH_MODULE_CATALOG_ENTRIES)[number],
  { readonly tier: 'optional' }
>['id']

export const OPTIONAL_PLUGIN_MODULE_IDS: readonly OptionalPluginModuleId[] = CLINMESH_MODULE_CATALOG
  .filter((entry): entry is ClinMeshModuleCatalogItem & { readonly id: OptionalPluginModuleId } => entry.tier === 'optional')
  .map(entry => entry.id)

const OPTIONAL_PLUGIN_ID_SET = new Set<string>(OPTIONAL_PLUGIN_MODULE_IDS)

export function isOptionalPluginModuleId(value: string): value is OptionalPluginModuleId {
  return OPTIONAL_PLUGIN_ID_SET.has(value)
}

export const NON_OPTIONAL_MODULE_IDS: readonly ClinMeshModuleId[] = CLINMESH_MODULE_CATALOG
  .filter(entry => entry.tier !== 'optional')
  .map(entry => entry.id)

/**
 * Default enabled optional plugins in `sandbox × full-hospital` preset:
 * `voice`, `drg-cn`, `fhir-interop`, `imaging-viewer` ON;
 * `collaboration-canvas`, `remote-distribution`, `lakehouse`, `agent-mirage` OFF.
 */
export const FULL_HOSPITAL_DEFAULT_OPTIONAL_MODULE_IDS: readonly OptionalPluginModuleId[] = [
  'drg-cn',
  'voice',
  'fhir-interop',
  'imaging-viewer',
] as const

/**
 * Default enabled optional plugins in `specialist-lite` and all `live` pilot presets:
 * all 8 optional plugins OFF by default.
 */
export const SPECIALIST_LITE_DEFAULT_OPTIONAL_MODULE_IDS: readonly OptionalPluginModuleId[] = [] as const

/**
 * Single source of truth for default enabled modules on `sandbox × full-hospital` boot
 * (eliminating the historical divergence between `DEFAULT_ENABLED_MODULE_IDS` and runtime seed).
 */
export const DEFAULT_ENABLED_MODULE_IDS: readonly ClinMeshModuleId[] = CLINMESH_MODULE_CATALOG
  .filter(entry => (
    entry.tier !== 'optional'
    || (FULL_HOSPITAL_DEFAULT_OPTIONAL_MODULE_IDS as readonly string[]).includes(entry.id)
  ))
  .map(entry => entry.id)

export type AssemblyPresetId = 'full-hospital' | 'specialist-lite' | 'p-01' | 'p-02' | 'p-03'

const SPECIALIST_LITE_SANDBOX_BASE_MODULES: readonly ClinMeshModuleId[] = [
  'identity',
  'hospital-catalog',
  'data-governance',
  'clinical-evidence',
  'cds',
  'outpatient',
  'agent-runtime',
  'case-simulation',
] as const

const LIVE_PILOT_P01_MODULES: readonly ClinMeshModuleId[] = [
  'identity',
  'hospital-catalog',
  'data-governance',
  'clinical-evidence',
  'cds',
  'outpatient',
  'agent-runtime',
] as const

const LIVE_PILOT_P02_MODULES: readonly ClinMeshModuleId[] = [
  'identity',
  'hospital-catalog',
  'data-governance',
  'clinical-evidence',
  'cds',
  'agent-runtime',
] as const

export function getPresetDefaultEnabledModuleIds(options: {
  readonly preset?: AssemblyPresetId | undefined
  readonly worldMode?: ModuleWorld | undefined
  readonly capabilityScope?: CapabilityScope | undefined
  readonly includeOutpatient?: boolean | undefined
} = {}): readonly ClinMeshModuleId[] {
  if (options.preset === 'full-hospital') {
    return [...DEFAULT_ENABLED_MODULE_IDS]
  }
  if (options.preset === 'specialist-lite') {
    return [...SPECIALIST_LITE_SANDBOX_BASE_MODULES]
  }
  if (options.preset === 'p-01') {
    return [...LIVE_PILOT_P01_MODULES]
  }
  if (options.preset === 'p-02') {
    return [...LIVE_PILOT_P02_MODULES]
  }
  if (options.preset === 'p-03') {
    return options.includeOutpatient === true
      ? [...LIVE_PILOT_P01_MODULES]
      : [...LIVE_PILOT_P02_MODULES]
  }

  const worldMode = options.worldMode ?? 'sandbox'
  const capabilityScope = options.capabilityScope ?? 'full-hospital'
  if (worldMode === 'sandbox' && capabilityScope === 'full-hospital') {
    return [...DEFAULT_ENABLED_MODULE_IDS]
  }
  if (worldMode === 'sandbox' && capabilityScope === 'specialist-lite') {
    return [...SPECIALIST_LITE_SANDBOX_BASE_MODULES]
  }
  return [...LIVE_PILOT_P01_MODULES]
}

function buildModuleRecord<TValue>(
  selector: (entry: ClinMeshModuleCatalogItem) => TValue,
): Readonly<Record<ClinMeshModuleId, TValue>> {
  const record = {} as Record<ClinMeshModuleId, TValue>
  for (const entry of CLINMESH_MODULE_CATALOG) {
    record[entry.id] = selector(entry)
  }
  return record
}

export const CLINMESH_MODULE_CATALOG_BY_ID: Readonly<Record<ClinMeshModuleId, ClinMeshModuleCatalogItem>> = buildModuleRecord(
  entry => entry,
)

export function getClinMeshModuleCatalogEntry(id: ClinMeshModuleId): ClinMeshModuleCatalogItem {
  return CLINMESH_MODULE_CATALOG_BY_ID[id]
}

export const MODULE_LAYER_MAP: Readonly<Record<ClinMeshModuleId, ModuleLayer>> = buildModuleRecord(
  entry => entry.layer,
)
