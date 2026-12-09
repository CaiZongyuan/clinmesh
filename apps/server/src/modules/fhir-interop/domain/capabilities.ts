import {
  fhirCapabilityRegistry,
  getExposedFhirResourceCapabilities,
  getFhirResourceCapability,
  getFhirResourceOwnership,
  getFhirResourceSearchParameters,
  isSignedFhirComposition,
  isSupportedFhirResourceType,
  isSupportedFhirSearchParameter,
  type CapabilityStatement,
  type FhirResourceCapability,
  type FhirResourceOwnerKind,
  type FhirSearchCapability,
  type FhirSliceExposureInput,
  type SupportedFhirResourceType,
} from '@clinmesh/contracts/fhir'

export type { FhirResourceOwnerKind, FhirSliceExposureInput, SupportedFhirResourceType }
export type SearchCapability = FhirSearchCapability
export {
  getFhirResourceCapability as getResourceCapability,
  getFhirResourceOwnership as getResourceOwnership,
  getFhirResourceSearchParameters as getResourceSearchParameters,
  isSignedFhirComposition,
  isSupportedFhirResourceType as isSupportedResourceType,
  isSupportedFhirSearchParameter as isSupportedSearchParameter,
}

const ALLOWED_CONTROL_SEARCH_PARAMETERS = new Set(['_count', '_cursor', '_total'])

function ownershipDocumentation(ownerKind: FhirResourceOwnerKind): string {
  if (ownerKind === 'domain-projection') {
    return 'Read-only projection of a domain-owned aggregate; generic FHIR writes are not supported.'
  }
  if (ownerKind === 'fhir-native-immutable') {
    return 'Immutable FHIR-native resource; corrections create a new resource through the owning command.'
  }
  return 'FHIR-native resource; workflow state transitions use the owning business command.'
}

export interface FhirExposurePolicy {
  readonly exposure: FhirSliceExposureInput | undefined
  readonly exposedResourceTypes: readonly SupportedFhirResourceType[]
  isExposedResourceType(resourceType: string): boolean
  getSearchParameter(resourceType: string, parameterName: string): FhirSearchCapability | undefined
  validateSearchParameters(
    resourceType: string,
    parameters: URLSearchParams,
  ): { readonly ok: true } | { readonly ok: false; readonly message: string }
  capabilityStatement(options?: { includeResources?: boolean }): CapabilityStatement
}

export function createCapabilityStatement(options: {
  includeResources?: boolean
  exposure?: FhirSliceExposureInput | undefined
} = {}): CapabilityStatement {
  const exposedResources = options.includeResources === true
    ? getExposedFhirResourceCapabilities(options.exposure)
    : undefined
  return {
    resourceType: 'CapabilityStatement',
    url: 'https://caizongyuan.github.io/clinmesh/fhir/CapabilityStatement/clinmesh-server',
    version: '0.0.0',
    name: 'ClinMeshServerCapabilityStatement',
    title: 'ClinMesh FHIR R5 Server Capability Statement',
    status: 'active',
    experimental: true,
    date: '2026-08-23T00:00:00Z',
    publisher: 'ClinMesh',
    kind: 'instance',
    software: {
      name: 'clinmesh-server',
      version: '0.0.0',
    },
    implementation: {
      description: 'ClinMesh synthetic hospital simulation FHIR R5 endpoint',
    },
    fhirVersion: fhirCapabilityRegistry.fhirVersion,
    format: ['application/fhir+json'],
    rest: [{
      mode: 'server',
      ...(exposedResources !== undefined && exposedResources.length > 0
        ? {
            resource: exposedResources.map(resourceCapability => ({
              type: resourceCapability.type,
              documentation: ownershipDocumentation(resourceCapability.ownerKind),
              interaction: resourceCapability.interactions.map(code => ({ code })),
              searchParam: resourceCapability.searchParameters.map(parameter => ({
                name: parameter.name,
                definition: parameter.definition,
                ...(parameter.target === undefined ? {} : { target: parameter.target }),
                type: parameter.type,
              })),
            })),
          }
        : {}),
    }],
  }
}

export function createFhirExposurePolicy(exposure?: FhirSliceExposureInput): FhirExposurePolicy {
  const capabilities: readonly FhirResourceCapability[] = getExposedFhirResourceCapabilities(exposure)
  const exposedResourceTypes: readonly SupportedFhirResourceType[] = Object.freeze(
    capabilities.map(entry => entry.type),
  )
  const capabilityByType = new Map<string, FhirResourceCapability>(
    capabilities.map(entry => [entry.type, entry]),
  )

  return {
    exposure,
    exposedResourceTypes,
    isExposedResourceType(resourceType: string): boolean {
      return capabilityByType.has(resourceType)
    },
    getSearchParameter(resourceType: string, parameterName: string): FhirSearchCapability | undefined {
      return capabilityByType.get(resourceType)?.searchParameters.find(param => param.name === parameterName)
    },
    validateSearchParameters(resourceType: string, parameters: URLSearchParams) {
      const capability = capabilityByType.get(resourceType)
      if (capability === undefined) {
        return {
          ok: false,
          message: `Resource type ${resourceType} is not exposed in the active runtime assembly slice`,
        }
      }
      for (const [parameterName, value] of parameters.entries()) {
        if (ALLOWED_CONTROL_SEARCH_PARAMETERS.has(parameterName)) continue
        const searchParam = capability.searchParameters.find(param => param.name === parameterName)
        if (searchParam === undefined) {
          return {
            ok: false,
            message: `Search parameter ${parameterName} is not supported for ${resourceType}`,
          }
        }
        if (searchParam.type === 'reference' && searchParam.target !== undefined) {
          const slashIndex = value.indexOf('/')
          if (slashIndex > 0) {
            const targetType = value.slice(0, slashIndex)
            if (!searchParam.target.includes(targetType)) {
              return {
                ok: false,
                message: `Search parameter ${parameterName} target ${targetType} is not supported for ${resourceType}`,
              }
            }
          }
        }
      }
      return { ok: true }
    },
    capabilityStatement(options: { includeResources?: boolean } = {}): CapabilityStatement {
      return createCapabilityStatement({
        ...options,
        exposure,
      })
    },
  }
}

export function operationOutcome(code: string, diagnostics: string) {
  return {
    resourceType: 'OperationOutcome' as const,
    issue: [{ severity: 'error' as const, code, diagnostics }],
  }
}

export function fhirErrorStatus(code: string): 400 | 403 | 404 | 412 {
  if (code === 'CROSS_MODULE_WRITE_FORBIDDEN') return 403
  if (code === 'NOT_FOUND') return 404
  if (code === 'CONFLICT') return 412
  return 400
}

export function fhirIssueCode(code: string): string {
  if (code === 'CROSS_MODULE_WRITE_FORBIDDEN') return 'forbidden'
  if (code === 'NOT_SUPPORTED') return 'not-supported'
  if (code === 'NOT_FOUND') return 'not-found'
  if (code === 'CONFLICT') return 'conflict'
  return 'invalid'
}
