import type {
  MedicalSpatialClinicalAiAdvisoryRequest,
  MedicalSpatialClinicalAiAdvisoryResponse,
  MedicalSpatialClinicalAiAdvisorySurface,
  MedicalSpatialCreateSessionRequest,
  MedicalSpatialDegradationCode,
  MedicalSpatialReleaseLeaseResponse,
  MedicalSpatialRenewLeaseResponse,
  MedicalSpatialSessionResponse,
  MedicalSpatialStatusResponse,
  MedicalSpatialStudyResearchHandoffResponse,
} from '@clinmesh/contracts/medical-spatial'
import {
  createPortToken,
  type ActorContext,
  type ModuleHealthStatus,
} from '../../kernel/index.ts'
import type { VerifiedCtDicomFile } from '../diagnostics/ports.ts'

export type MedicalSpatialErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 503 | 504

export class MedicalSpatialError extends Error {
  readonly code: string
  readonly status: MedicalSpatialErrorStatus
  readonly degradedReasonCode?: MedicalSpatialDegradationCode | undefined

  constructor(
    code: string,
    message: string,
    status: MedicalSpatialErrorStatus,
    degradedReasonCode?: MedicalSpatialDegradationCode,
  ) {
    super(message)
    this.name = 'MedicalSpatialError'
    this.code = code
    this.status = status
    if (degradedReasonCode !== undefined) {
      this.degradedReasonCode = degradedReasonCode
    }
  }
}

export interface MedicalSpatialStudioSession {
  readonly origin: string
  readonly workspaceId: string
  readonly projectId: string
  readonly sessionToken: string
  readonly volumeRef?: string | undefined
  readonly segmentationRef?: string | undefined
}

export interface MedicalSpatialStudioLease extends MedicalSpatialStudioSession {
  readonly leaseId: string
  readonly leaseExpiresAt: string
}

export interface MedicalSpatialStudioOpenOptions {
  readonly workspaceDir: string
  readonly parentOrigin: string
  readonly readOnly?: boolean | undefined
  readonly headless?: boolean | undefined
  readonly allowAllProjects?: boolean | undefined
  readonly seedFixture?: 'none' | 'synthetic-phantom' | undefined
}

export interface MedicalSpatialStudioRuntime {
  acquire(options: MedicalSpatialStudioOpenOptions): Promise<MedicalSpatialStudioLease>
  renewLease(workspaceDir: string, leaseId: string): boolean
  release(workspaceDir: string, leaseId: string): void
  close(workspaceDir: string): Promise<void>
  shutdown(): Promise<void>
  getRecentDiagnostics?(): readonly string[]
}

export interface MedicalSpatialStudioRuntimeFactoryOptions {
  readonly root?: string | undefined
  readonly serverEntry?: string | undefined
  readonly workerCommand?: string | undefined
  readonly workerArgs?: readonly string[] | undefined
  readonly projectId: string
  readonly leaseTtlMs: number
  readonly idleGraceMs: number
  readonly maxLifetimeMs: number
  readonly maxSessions: number
}

export type MedicalSpatialRuntimeFactory = (
  options: MedicalSpatialStudioRuntimeFactoryOptions,
) => Promise<MedicalSpatialStudioRuntime> | MedicalSpatialStudioRuntime

export interface MedicalSpatialStudyImportInput {
  readonly origin: string
  readonly workspaceId: string
  readonly projectId: string
  readonly projectName?: string | undefined
  readonly volumeName?: string | undefined
  readonly sessionToken: string
  readonly studyCacheKey: string
  readonly dicomFiles: readonly VerifiedCtDicomFile[]
}

export interface MedicalSpatialStudyImportResult {
  readonly projectId: string
  readonly volumeRef: string
}

export type MedicalSpatialStudyImporter = (
  input: MedicalSpatialStudyImportInput,
) => Promise<MedicalSpatialStudyImportResult>

export interface MedicalSpatialClinicalAiAdvisoryRunInput {
  readonly origin: string
  readonly workspaceId: string
  readonly projectId: string
  readonly volumeRef: string
  readonly sessionToken: string
  readonly modelId: string
  readonly backend?: string | undefined
  readonly device?: 'auto' | 'gpu' | 'cpu' | undefined
  readonly advisoryCacheKey: string
  readonly runNonce?: string | undefined
}

export interface MedicalSpatialClinicalAiAdvisoryRunResult {
  readonly modelId: string
  readonly modelDisplayName: string
  readonly backend: string
  readonly deviceUsed: string
  readonly segmentationRef: string
  readonly surfaces: readonly MedicalSpatialClinicalAiAdvisorySurface[]
}

export type MedicalSpatialClinicalAiAdvisoryRunner = (
  input: MedicalSpatialClinicalAiAdvisoryRunInput,
) => Promise<MedicalSpatialClinicalAiAdvisoryRunResult>

export interface MedicalSpatialPort {
  getStatus(actor: ActorContext): Promise<MedicalSpatialStatusResponse>
  createResearchSession(input: {
    readonly actor: ActorContext
    readonly parentOrigin: string
    readonly request?: MedicalSpatialCreateSessionRequest | undefined
  }): Promise<MedicalSpatialSessionResponse>
  createClinicalStudySession(input: {
    readonly actor: ActorContext
    readonly parentOrigin: string
    readonly studyId: string
  }): Promise<MedicalSpatialSessionResponse>
  handoffClinicalStudyToResearch(input: {
    readonly actor: ActorContext
    readonly parentOrigin: string
    readonly studyId: string
    readonly title?: string | undefined
  }): Promise<MedicalSpatialStudyResearchHandoffResponse>
  getClinicalStudyAiAdvisory(input: {
    readonly actor: ActorContext
    readonly parentOrigin: string
    readonly studyId: string
    readonly modelId?: string | undefined
  }): Promise<MedicalSpatialClinicalAiAdvisoryResponse>
  runClinicalStudyAiAdvisory(input: {
    readonly actor: ActorContext
    readonly parentOrigin: string
    readonly studyId: string
    readonly request?: MedicalSpatialClinicalAiAdvisoryRequest | undefined
  }): Promise<MedicalSpatialClinicalAiAdvisoryResponse>
  renewLease(input: {
    readonly actor: ActorContext
    readonly leaseId: string
  }): MedicalSpatialRenewLeaseResponse
  releaseLease(input: {
    readonly actor: ActorContext
    readonly leaseId: string
  }): MedicalSpatialReleaseLeaseResponse
  proxyCoreRequest(input: {
    readonly actor: ActorContext
    readonly leaseId: string
    readonly method: 'GET' | 'POST'
    readonly corePath: string
    readonly search: string
    readonly headers: Headers
    readonly body?: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array | null | undefined
    readonly signal?: AbortSignal | undefined
  }): Promise<Response>
  getMaxProxyBodyBytes?(): number
  getRecentDiagnostics?(): readonly string[]
  getHealthStatus(): ModuleHealthStatus
  shutdown(): Promise<void>
}

export const MEDICAL_SPATIAL_PORT = createPortToken<MedicalSpatialPort>('medical-spatial.port', {
  owner: 'medical-spatial',
  description: 'Optional L4 Medical Spatial 3D imaging sidecar runtime, lease control plane, and clinical read-only MPR bridge',
})
