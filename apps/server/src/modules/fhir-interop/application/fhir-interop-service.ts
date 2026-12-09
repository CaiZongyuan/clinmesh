import type { CapabilityStatement, FhirSliceExposureInput, SupportedFhirResourceType } from '@clinmesh/contracts/fhir'
import type { FhirAccessPredicatePort, FhirRepository, RepositoryContext } from '../../../kernel/index.ts'
import { createFhirExposurePolicy, type FhirExposurePolicy } from '../domain/capabilities.ts'
import type { FhirInteropPort, FhirInteropRuntime } from '../ports.ts'

export class FhirInteropService implements FhirInteropPort {
  readonly repository: FhirRepository
  readonly #resolveContext: (request: Request) => Promise<RepositoryContext> | RepositoryContext
  #accessPredicatePort: FhirAccessPredicatePort | undefined
  #policy: FhirExposurePolicy

  constructor(runtime: FhirInteropRuntime) {
    this.repository = runtime.repository
    this.#resolveContext = runtime.resolveContext
    this.#accessPredicatePort = runtime.getAccessPredicatePort?.()
    this.#policy = runtime.getExposurePolicy?.() ?? createFhirExposurePolicy(runtime.exposure)
  }

  get exposedResourceTypes(): readonly SupportedFhirResourceType[] {
    return this.#policy.exposedResourceTypes
  }

  resolveContext(request: Request): Promise<RepositoryContext> | RepositoryContext {
    return this.#resolveContext(request)
  }

  getAccessPredicatePort(): FhirAccessPredicatePort | undefined {
    return this.#accessPredicatePort
  }

  setAccessPredicatePort(port: FhirAccessPredicatePort | undefined): void {
    this.#accessPredicatePort = port
  }

  getExposurePolicy(): FhirExposurePolicy {
    return this.#policy
  }

  setExposure(exposure: FhirSliceExposureInput): void {
    this.#policy = createFhirExposurePolicy(exposure)
  }

  capabilityStatement(options: { includeResources?: boolean } = {}): CapabilityStatement {
    return this.#policy.capabilityStatement(options)
  }
}
