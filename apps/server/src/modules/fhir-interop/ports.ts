import type { CapabilityStatement, FhirSliceExposureInput, SupportedFhirResourceType } from '@clinmesh/contracts/fhir'
import {
  createPortToken,
  type FhirAccessPredicatePort,
  type FhirRepository,
  type RepositoryContext,
} from '../../kernel/index.ts'
import type { FhirExposurePolicy } from './domain/capabilities.ts'

export interface FhirInteropRuntime {
  readonly repository: FhirRepository
  readonly exposure?: FhirSliceExposureInput | undefined
  resolveContext(request: Request): Promise<RepositoryContext> | RepositoryContext
  getAccessPredicatePort?(): FhirAccessPredicatePort | undefined
  getExposurePolicy?(): FhirExposurePolicy
  capabilityStatement?(options?: { includeResources?: boolean }): CapabilityStatement
}

export interface FhirInteropPort extends FhirInteropRuntime {
  readonly exposedResourceTypes: readonly SupportedFhirResourceType[]
  capabilityStatement(options?: { includeResources?: boolean }): CapabilityStatement
  getExposurePolicy(): FhirExposurePolicy
  setAccessPredicatePort?(port: FhirAccessPredicatePort | undefined): void
  setExposure?(exposure: FhirSliceExposureInput): void
}

export const FHIR_INTEROP_PORT = createPortToken<FhirInteropPort>('fhir-interop.port', {
  owner: 'fhir-interop',
  description: 'Optional L4 read-only FHIR R5 5.0.0 interoperability facade',
})
