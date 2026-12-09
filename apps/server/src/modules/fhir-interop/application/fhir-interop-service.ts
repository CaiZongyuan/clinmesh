import type { CapabilityStatement, FhirSliceExposureInput, SupportedFhirResourceType } from '@clinmesh/contracts/fhir'
import type { FhirRepository, RepositoryContext } from '../../../kernel/index.ts'
import { createFhirExposurePolicy, type FhirExposurePolicy } from '../domain/capabilities.ts'
import type { FhirInteropPort, FhirInteropRuntime } from '../ports.ts'

export class FhirInteropService implements FhirInteropPort {
  readonly repository: FhirRepository
  readonly #resolveContext: (request: Request) => Promise<RepositoryContext> | RepositoryContext
  #policy: FhirExposurePolicy

  constructor(runtime: FhirInteropRuntime) {
    this.repository = runtime.repository
    this.#resolveContext = runtime.resolveContext
    this.#policy = runtime.getExposurePolicy?.() ?? createFhirExposurePolicy(runtime.exposure)
  }

  get exposedResourceTypes(): readonly SupportedFhirResourceType[] {
    return this.#policy.exposedResourceTypes
  }

  resolveContext(request: Request): Promise<RepositoryContext> | RepositoryContext {
    return this.#resolveContext(request)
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
