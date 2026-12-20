import { z } from 'zod'
import {
  getAssemblyPresetDefinition,
  type AssemblyPresetId,
  type CapabilityScope,
  type ContractModuleId,
} from './module-ids.ts'

export const fhirVersionSchema = z.literal('5.0.0')

export const supportedFhirResourceTypes = [
  'Patient',
  'AllergyIntolerance',
  'Condition',
  'Encounter',
  'Task',
  'CarePlan',
  'Account',
  'ChargeItem',
  'Observation',
  'ServiceRequest',
  'Specimen',
  'DiagnosticReport',
  'DocumentReference',
  'MedicationRequest',
  'MedicationDispense',
  'MedicationAdministration',
  'Procedure',
  'Organization',
  'Location',
  'Practitioner',
  'PractitionerRole',
  'Medication',
  'Composition',
  'Bundle',
  'Provenance',
  'InventoryItem',
  'AuditEvent',
  'Consent',
  'ImagingStudy',
] as const

export const supportedFhirResourceTypeSchema = z.enum(supportedFhirResourceTypes)
export type SupportedFhirResourceType = z.infer<typeof supportedFhirResourceTypeSchema>

export type FhirResourceOwnerKind =
  | 'domain-projection'
  | 'fhir-native'
  | 'fhir-native-immutable'

export interface FhirSearchCapability {
  definition: string
  name: string
  paths?: string[]
  target?: string[]
  type: 'reference' | 'string' | 'token'
}

export interface FhirResourceCapability {
  interactions: readonly ['read', 'vread', 'history-instance', 'search-type']
  ownerKind: FhirResourceOwnerKind
  searchParameters: FhirSearchCapability[]
  type: z.infer<typeof supportedFhirResourceTypeSchema>
}

const readSearchInteractions = ['read', 'vread', 'history-instance', 'search-type'] as const

function resource(
  type: z.infer<typeof supportedFhirResourceTypeSchema>,
  ownerKind: FhirResourceOwnerKind = 'fhir-native',
  searchParameters: FhirSearchCapability[] = [],
): FhirResourceCapability {
  return { interactions: readSearchInteractions, ownerKind, searchParameters, type }
}

function referenceSearch(
  name: string,
  definition: string,
  paths: string[],
  target: string[],
): FhirSearchCapability {
  return { definition, name, paths, target, type: 'reference' }
}

function patientSearch(path: string): FhirSearchCapability {
  return referenceSearch(
    'patient',
    'http://hl7.org/fhir/SearchParameter/clinical-patient',
    [path],
    ['Patient'],
  )
}

function encounterSearch(
  definition = 'http://hl7.org/fhir/SearchParameter/clinical-encounter',
): FhirSearchCapability {
  return referenceSearch('encounter', definition, ['encounter'], ['Encounter'])
}

export const fhirCapabilityRegistry = {
  fhirVersion: '5.0.0',
  resources: [
    resource('Patient', 'fhir-native', [{
      name: 'name',
      definition: 'http://hl7.org/fhir/SearchParameter/Patient-name',
      type: 'string',
    }, {
      name: 'identifier',
      definition: 'http://hl7.org/fhir/SearchParameter/Patient-identifier',
      type: 'token',
    }]),
    resource('AllergyIntolerance', 'fhir-native', [patientSearch('patient')]),
    resource('Condition', 'fhir-native', [patientSearch('subject'), encounterSearch()]),
    resource('Encounter', 'fhir-native', [patientSearch('subject')]),
    resource('CarePlan', 'domain-projection', [patientSearch('subject'), encounterSearch()]),
    resource('Task', 'fhir-native', [
      patientSearch('for'),
      referenceSearch(
        'focus',
        'http://hl7.org/fhir/SearchParameter/Task-focus',
        ['focus'],
        ['Encounter', 'ServiceRequest', 'MedicationRequest', 'DiagnosticReport'],
      ),
    ]),
    resource('Account', 'fhir-native', [patientSearch('subject')]),
    resource('ChargeItem', 'fhir-native', [patientSearch('subject'), encounterSearch()]),
    resource('Observation', 'fhir-native', [patientSearch('subject'), encounterSearch()]),
    resource('ServiceRequest', 'fhir-native', [patientSearch('subject'), encounterSearch()]),
    resource('Specimen', 'fhir-native', [patientSearch('subject')]),
    resource('DiagnosticReport', 'fhir-native', [patientSearch('subject'), encounterSearch()]),
    resource('DocumentReference', 'fhir-native', [
      patientSearch('subject'),
      referenceSearch(
        'encounter',
        'http://hl7.org/fhir/SearchParameter/clinical-encounter',
        ['context'],
        ['Encounter'],
      ),
    ]),
    resource('MedicationRequest', 'fhir-native', [
      patientSearch('subject'),
      encounterSearch('http://hl7.org/fhir/SearchParameter/medications-encounter'),
    ]),
    resource('MedicationDispense', 'fhir-native', [
      patientSearch('subject'),
      encounterSearch(),
      referenceSearch(
        'prescription',
        'http://hl7.org/fhir/SearchParameter/medications-prescription',
        ['authorizingPrescription'],
        ['MedicationRequest'],
      ),
    ]),
    resource('MedicationAdministration', 'fhir-native', [
      patientSearch('subject'), encounterSearch('http://hl7.org/fhir/SearchParameter/medications-encounter'),
      referenceSearch('request', 'http://hl7.org/fhir/SearchParameter/MedicationAdministration-request', ['request'], ['MedicationRequest']),
    ]),
    resource('Organization'),
    resource('Location'),
    resource('Practitioner'),
    resource('PractitionerRole'),
    resource('Medication'),
    resource('Composition', 'fhir-native-immutable', [patientSearch('subject'), encounterSearch()]),
    resource('Bundle', 'fhir-native-immutable'),
    resource('Provenance', 'fhir-native-immutable', [referenceSearch(
      'target',
      'http://hl7.org/fhir/SearchParameter/Provenance-target',
      ['target'],
      [
        'Bundle',
        'Composition',
        'Condition',
        'DiagnosticReport',
        'DocumentReference',
        'Encounter',
        'MedicationRequest',
        'Observation',
        'ServiceRequest',
        'Specimen',
        'Task',
      ],
    )]),
    resource('Procedure', 'domain-projection', [patientSearch('subject'), encounterSearch()]),
    resource('InventoryItem', 'domain-projection'),
    resource('AuditEvent', 'domain-projection'),
    resource('Consent', 'domain-projection', [patientSearch('subject')]),
    resource('ImagingStudy', 'domain-projection', [patientSearch('subject'), encounterSearch()]),
  ],
} satisfies {
  fhirVersion: z.infer<typeof fhirVersionSchema>
  resources: FhirResourceCapability[]
}

export function getFhirResourceCapability(resourceType: string): FhirResourceCapability | undefined {
  return fhirCapabilityRegistry.resources.find(candidate => candidate.type === resourceType)
}

export function getFhirResourceSearchParameters(resourceType: string): FhirSearchCapability[] {
  return [...(getFhirResourceCapability(resourceType)?.searchParameters ?? [])]
}

export function getFhirResourceOwnership(resourceType: string): FhirResourceOwnerKind | undefined {
  return getFhirResourceCapability(resourceType)?.ownerKind
}

export function isSupportedFhirResourceType(resourceType: string): boolean {
  return getFhirResourceCapability(resourceType) !== undefined
}

export function isSupportedFhirSearchParameter(resourceType: string, parameter: string): boolean {
  return getFhirResourceCapability(resourceType)?.searchParameters.some(
    searchParameter => searchParameter.name === parameter,
  ) ?? false
}

/** 专科轻切面与真实世界试点切片中仅作内部存储、不进入对外 FHIR 白名单的资源类型。 */
export const SPECIALIST_LITE_INTERNAL_ONLY_FHIR_RESOURCES: readonly SupportedFhirResourceType[] = Object.freeze([
  'Task',
  'Account',
])

const SPECIALIST_LITE_INTERNAL_ONLY_SET = new Set<SupportedFhirResourceType>(
  SPECIALIST_LITE_INTERNAL_ONLY_FHIR_RESOURCES,
)

/** P-01（诊前与诊中协作）对外可读 FHIR 资源白名单（Composition 仅暴露已签署版本）。 */
export const P01_FHIR_EXPOSED_RESOURCES: readonly SupportedFhirResourceType[] = Object.freeze([
  'Patient',
  'Practitioner',
  'PractitionerRole',
  'Organization',
  'Encounter',
  'Condition',
  'AllergyIntolerance',
  'Observation',
  'DocumentReference',
  'Composition',
])

/** P-02（检查结果闭环）对外可读 FHIR 资源白名单。 */
export const P02_FHIR_EXPOSED_RESOURCES: readonly SupportedFhirResourceType[] = Object.freeze([
  'CarePlan',
  'Patient',
  'Practitioner',
  'ServiceRequest',
  'DiagnosticReport',
  'Observation',
  'DocumentReference',
])

/** 已签署病历 Composition 允许对外只读暴露的状态集合（未签署草稿不得暴露）。 */
export const SIGNED_COMPOSITION_FHIR_STATUSES = ['final', 'amended'] as const

const SIGNED_COMPOSITION_STATUS_SET = new Set<string>(SIGNED_COMPOSITION_FHIR_STATUSES)

const FULL_HOSPITAL_MODULE_FHIR_RESOURCES: Readonly<Partial<Record<ContractModuleId, readonly SupportedFhirResourceType[]>>> = Object.freeze({
  'longitudinal-care': ['CarePlan'],
  identity: ['Patient', 'Practitioner', 'PractitionerRole', 'Organization', 'AuditEvent', 'Consent'],
  'hospital-catalog': ['Organization', 'Location', 'Practitioner', 'PractitionerRole', 'Medication'],
  'clinical-evidence': [
    'Patient',
    'AllergyIntolerance',
    'Condition',
    'Observation',
    'ServiceRequest',
    'DiagnosticReport',
    'DocumentReference',
    'Provenance',
  ],
  cds: ['Observation', 'Provenance'],
  diagnostics: ['ServiceRequest', 'Specimen', 'DiagnosticReport', 'Observation', 'ImagingStudy', 'Task', 'Provenance'],
  pharmacy: [
    'Medication',
    'MedicationRequest',
    'MedicationDispense',
    'MedicationAdministration',
    'InventoryItem',
    'Task',
    'Provenance',
  ],
  billing: ['Account', 'ChargeItem', 'Provenance'],
  outpatient: [
    'Patient',
    'AllergyIntolerance',
    'Condition',
    'Encounter',
    'Observation',
    'DocumentReference',
    'Composition',
    'Bundle',
    'Provenance',
    'Task',
    'Account',
  ],
  inpatient: [
    'Patient',
    'AllergyIntolerance',
    'Condition',
    'Encounter',
    'Observation',
    'Procedure',
    'Composition',
    'Bundle',
    'Provenance',
    'Task',
    'Account',
  ],
})

const SPECIALIST_LITE_MODULE_FHIR_RESOURCES: Readonly<Partial<Record<ContractModuleId, readonly SupportedFhirResourceType[]>>> = Object.freeze({
  'longitudinal-care': ['CarePlan'],
  identity: ['Patient', 'Practitioner'],
  'clinical-evidence': ['ServiceRequest', 'DiagnosticReport', 'Observation', 'DocumentReference'],
  cds: ['Observation'],
  outpatient: [
    'PractitionerRole',
    'Organization',
    'Encounter',
    'Condition',
    'AllergyIntolerance',
    'Observation',
    'DocumentReference',
    'Composition',
  ],
  diagnostics: ['ServiceRequest', 'Specimen', 'DiagnosticReport', 'Observation', 'ImagingStudy'],
  pharmacy: ['Medication', 'MedicationRequest', 'MedicationDispense', 'MedicationAdministration', 'InventoryItem'],
  billing: ['ChargeItem'],
  inpatient: ['Encounter', 'Condition', 'AllergyIntolerance', 'Observation', 'Procedure', 'Composition'],
})

const P01_CLINICAL_EVIDENCE_FHIR_RESOURCES: readonly SupportedFhirResourceType[] = Object.freeze([
  'Observation',
  'DocumentReference',
])

export interface FhirSliceExposureInput {
  readonly bootedModules?: readonly ContractModuleId[] | undefined
  readonly capabilityScope?: CapabilityScope | undefined
  readonly preset?: AssemblyPresetId | undefined
}

/**
 * 按当前装配切片（模块投影 + 预设显式边界）确定性计算对外可读的 FHIR R5 资源白名单。
 * 未传任何切片约束时保留全院 28 类资源，确保既有全院与独立路由测试零回退。
 */
export function resolveExposedFhirResourceTypes(
  input?: FhirSliceExposureInput,
): readonly SupportedFhirResourceType[] {
  const allTypes = fhirCapabilityRegistry.resources.map(entry => entry.type)
  if (
    input === undefined
    || (input.bootedModules === undefined && input.capabilityScope === undefined && input.preset === undefined)
  ) {
    return allTypes
  }

  const effectiveScope: CapabilityScope = input.capabilityScope
    ?? (input.preset === undefined
      ? 'full-hospital'
      : getAssemblyPresetDefinition(input.preset).capabilityScope)

  if (effectiveScope === 'full-hospital') {
    if (input.bootedModules === undefined) {
      return allTypes
    }
    const allowed = new Set<SupportedFhirResourceType>()
    for (const moduleId of input.bootedModules) {
      for (const resourceType of FULL_HOSPITAL_MODULE_FHIR_RESOURCES[moduleId] ?? []) {
        allowed.add(resourceType)
      }
    }
    return allTypes.filter(type => allowed.has(type))
  }

  const effectiveModules = input.bootedModules
    ?? getAssemblyPresetDefinition(input.preset ?? 'specialist-lite').defaultEnabledModules
  const allowed = new Set<SupportedFhirResourceType>()
  for (const moduleId of effectiveModules) {
    const projected = moduleId === 'clinical-evidence' && input.preset === 'p-01'
      ? P01_CLINICAL_EVIDENCE_FHIR_RESOURCES
      : (SPECIALIST_LITE_MODULE_FHIR_RESOURCES[moduleId] ?? [])
    for (const resourceType of projected) {
      if (!SPECIALIST_LITE_INTERNAL_ONLY_SET.has(resourceType)) {
        allowed.add(resourceType)
      }
    }
  }
  return allTypes.filter(type => allowed.has(type))
}

/**
 * 返回按切片裁剪后的 FHIR 资源能力清单，并同步裁剪全部 reference `searchParameters.target`
 * （目标集为空的引用搜索参数一并移除，避免 `CapabilityStatement` 引用未开放资源）。
 */
export function getExposedFhirResourceCapabilities(
  input?: FhirSliceExposureInput,
): FhirResourceCapability[] {
  const allowedTypes = resolveExposedFhirResourceTypes(input)
  const allowedSet = new Set<string>(allowedTypes)

  return fhirCapabilityRegistry.resources
    .filter(resourceCapability => allowedSet.has(resourceCapability.type))
    .map((resourceCapability) => {
      const prunedSearchParameters: FhirSearchCapability[] = []
      for (const parameter of resourceCapability.searchParameters) {
        if (parameter.type === 'reference' && parameter.target !== undefined) {
          const prunedTargets = parameter.target.filter(targetType => allowedSet.has(targetType))
          if (prunedTargets.length === 0) continue
          prunedSearchParameters.push({
            ...parameter,
            target: prunedTargets,
          })
        } else {
          prunedSearchParameters.push({ ...parameter })
        }
      }
      return {
        ...resourceCapability,
        searchParameters: prunedSearchParameters,
      }
    })
}

/** 校验 FHIR 资源若为病历 `Composition`，必须属于已签署/已修订状态（未签署草稿返回 `false`）。 */
export function isSignedFhirComposition(resource: FhirResource): boolean {
  if (resource.resourceType !== 'Composition') return true
  return typeof resource.status === 'string' && SIGNED_COMPOSITION_STATUS_SET.has(resource.status)
}

export const fhirReferenceSchema = z.object({
  reference: z.string().regex(/^[A-Z][A-Za-z]+\/[A-Za-z0-9.-]{1,64}$/),
  display: z.string().min(1).optional(),
})

export const fhirResourceSchema = z.object({
  resourceType: z.string().regex(/^[A-Z][A-Za-z]+$/),
  id: z.string().regex(/^[A-Za-z0-9.-]{1,64}$/),
  meta: z.object({
    versionId: z.string().regex(/^\d+$/),
    lastUpdated: z.iso.datetime({ offset: true }),
  }).loose().optional(),
}).loose()

export const operationOutcomeSchema = z.object({
  resourceType: z.literal('OperationOutcome'),
  issue: z.array(z.object({
    severity: z.enum(['fatal', 'error', 'warning', 'information', 'success']),
    code: z.string().min(1),
    diagnostics: z.string().min(1).optional(),
  }).loose()).min(1),
}).loose()

const fhirBundleEntrySchema = z.object({
  fullUrl: z.url().optional(),
  resource: fhirResourceSchema,
})

export const fhirBundleSchema = z.object({
  resourceType: z.literal('Bundle'),
  type: z.enum(['searchset', 'history']),
  total: z.number().int().nonnegative().optional(),
  link: z.array(z.object({
    relation: z.string().min(1),
    url: z.url(),
  })).optional(),
  entry: z.array(fhirBundleEntrySchema).optional(),
}).loose()

export const fhirDocumentBundleSchema = fhirResourceSchema.extend({
  resourceType: z.literal('Bundle'),
  type: z.literal('document'),
  identifier: z.object({
    system: z.url(),
    value: z.string().min(1),
  }).loose(),
  timestamp: z.iso.datetime({ offset: true }),
  entry: z.array(fhirBundleEntrySchema.extend({ fullUrl: z.url() })).min(1),
}).loose()

export const capabilityStatementSchema = z.object({
  resourceType: z.literal('CapabilityStatement'),
  url: z.url(),
  version: z.string().min(1),
  name: z.string().min(1),
  title: z.string().min(1),
  status: z.literal('active'),
  experimental: z.boolean(),
  date: z.iso.datetime({ offset: true }),
  publisher: z.string().min(1),
  kind: z.literal('instance'),
  software: z.object({
    name: z.string().min(1),
    version: z.string().min(1),
  }),
  implementation: z.object({
    description: z.string().min(1),
  }),
  fhirVersion: fhirVersionSchema,
  format: z.array(z.literal('application/fhir+json')).min(1),
  rest: z.array(z.object({
    mode: z.literal('server'),
    resource: z.array(z.object({
      type: z.string().regex(/^[A-Z][A-Za-z]+$/),
      documentation: z.string().min(1).optional(),
      interaction: z.array(z.object({
        code: z.enum(['read', 'vread', 'update', 'create', 'history-instance', 'search-type']),
      })).optional(),
      searchParam: z.array(z.object({
        name: z.string().min(1),
        definition: z.url(),
        target: z.array(z.string().regex(/^[A-Z][A-Za-z]+$/)).min(1).optional(),
        type: z.enum(['number', 'date', 'string', 'token', 'reference', 'composite', 'quantity', 'uri', 'special']),
      })).optional(),
    })).min(1).optional(),
  })).min(1),
})

export type FhirReference = z.infer<typeof fhirReferenceSchema>
export type FhirResource = z.infer<typeof fhirResourceSchema>
export type FhirBundle = z.infer<typeof fhirBundleSchema>
export type FhirDocumentBundle = z.infer<typeof fhirDocumentBundleSchema>
export type OperationOutcome = z.infer<typeof operationOutcomeSchema>
export type CapabilityStatement = z.infer<typeof capabilityStatementSchema>
