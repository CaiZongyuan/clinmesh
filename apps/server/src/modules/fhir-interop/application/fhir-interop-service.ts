import type { CapabilityStatement } from '@clinmesh/contracts/fhir'
import type { FhirRepository, RepositoryContext } from '../../../kernel/index.ts'
import { createCapabilityStatement } from '../domain/capabilities.ts'
import type { FhirInteropPort, FhirInteropRuntime } from '../ports.ts'

export class FhirInteropService implements FhirInteropPort {
  readonly repository: FhirRepository
  readonly #resolveContext: (request: Request) => Promise<RepositoryContext> | RepositoryContext

  constructor(runtime: FhirInteropRuntime) {
    this.repository = runtime.repository
    this.#resolveContext = runtime.resolveContext
  }

  resolveContext(request: Request): Promise<RepositoryContext> | RepositoryContext {
    return this.#resolveContext(request)
  }

  capabilityStatement(options: { includeResources?: boolean } = {}): CapabilityStatement {
    return createCapabilityStatement(options)
  }
}
