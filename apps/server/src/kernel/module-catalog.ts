import { worldModeSchema, type WorldMode } from '@clinmesh/contracts/runtime-assembly'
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
