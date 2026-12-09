import {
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
import { createCapabilityStatement } from '../../../fhir/capabilities.ts'

export type { FhirResourceOwnerKind, FhirSliceExposureInput, SupportedFhirResourceType }
export type SearchCapability = FhirSearchCapability
export {
  createCapabilityStatement,
  getFhirResourceCapability as getResourceCapability,
  getFhirResourceOwnership as getResourceOwnership,
  getFhirResourceSearchParameters as getResourceSearchParameters,
  isSignedFhirComposition,
  isSupportedFhirResourceType as isSupportedResourceType,
  isSupportedFhirSearchParameter as isSupportedSearchParameter,
}

const ALLOWED_CONTROL_SEARCH_PARAMETERS = new Set(['_count', '_cursor', '_total'])
const FHIR_REFERENCE_SEARCH_VALUE_PATTERN = /^([A-Z][A-Za-z]+)\/([A-Za-z0-9.-]{1,64})$/

export interface FhirExposurePolicy {
  readonly exposure: FhirSliceExposureInput | undefined
  readonly exposedResourceTypes: readonly SupportedFhirResourceType[]
  isExposedResourceType(resourceType: string): boolean
  getSearchParameter(resourceType: string, parameterName: string): FhirSearchCapability | undefined
  validateSearchParameters(
    resourceType: string,
    parameters: URLSearchParams,
  ): { readonly ok: true } | { readonly ok: false; readonly code: 'INVALID' | 'NOT_SUPPORTED'; readonly message: string }
  capabilityStatement(options?: { includeResources?: boolean }): CapabilityStatement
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
          code: 'NOT_SUPPORTED',
          message: `Resource type ${resourceType} is not exposed in the active runtime assembly slice`,
        }
      }
      for (const [parameterName, value] of parameters.entries()) {
        if (ALLOWED_CONTROL_SEARCH_PARAMETERS.has(parameterName)) continue
        const searchParam = capability.searchParameters.find(param => param.name === parameterName)
        if (searchParam === undefined) {
          return {
            ok: false,
            code: 'NOT_SUPPORTED',
            message: `Search parameter ${parameterName} is not supported for ${resourceType}`,
          }
        }
        if (searchParam.type === 'reference') {
          const match = FHIR_REFERENCE_SEARCH_VALUE_PATTERN.exec(value)
          if (match === null) {
            return {
              ok: false,
              code: 'INVALID',
              message: `Search parameter ${parameterName} requires a single relative FHIR reference "<ResourceType>/<id>"`,
            }
          }
          const targetType = match[1]!
          if (searchParam.target !== undefined && !searchParam.target.includes(targetType)) {
            return {
              ok: false,
              code: 'NOT_SUPPORTED',
              message: `Search parameter ${parameterName} target ${targetType} is not supported for ${resourceType}`,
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
