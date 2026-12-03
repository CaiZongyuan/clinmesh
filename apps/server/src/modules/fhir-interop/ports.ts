import type { CapabilityStatement } from '@clinmesh/contracts/fhir'
import {
  createPortToken,
  type FhirRepository,
  type RepositoryContext,
} from '../../kernel/index.ts'

export interface FhirInteropRuntime {
  readonly repository: FhirRepository
  resolveContext(request: Request): Promise<RepositoryContext> | RepositoryContext
}

export interface FhirInteropPort extends FhirInteropRuntime {
  capabilityStatement(options?: { includeResources?: boolean }): CapabilityStatement
}

export const FHIR_INTEROP_PORT = createPortToken<FhirInteropPort>('fhir-interop.port', {
  owner: 'fhir-interop',
  description: 'Optional L4 read-only FHIR R5 5.0.0 interoperability facade',
})
