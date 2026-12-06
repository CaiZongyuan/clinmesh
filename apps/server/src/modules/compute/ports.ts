import type {
  CancelComputeJobResponse,
  ComputeJobLogBatch,
  ComputeJobSpecInput,
  ComputeLogStream,
  ComputeProvidersResponse,
  ComputeTrustProfileConfig,
  GetComputeJobResponse,
  ListComputeJobsQuery,
  ListComputeJobsResponse,
  PublishComputeJobResponse,
  SubmitComputeJobResponse,
  UpdateComputeConfigRequest,
} from '@clinmesh/contracts/compute-job'
import { createPortToken } from '../../kernel/index.ts'

export interface ComputeActorContext {
  readonly actorId: string
  readonly workspaceId: string
  readonly epoch: string
  readonly roleCode: string
}

export interface OrphanRecoveryReport {
  readonly scannedCount: number
  readonly recoveredCompletedJobIds: readonly string[]
  readonly markedFailedJobIds: readonly string[]
}

export interface SubmitComputeJobOptions {
  /**
   * When true, awaits asynchronous execution completion before returning.
   * Useful in deterministic tests or synchronous workflows; HTTP POST defaults to async dispatch.
   */
  readonly waitForCompletion?: boolean
}

export interface ComputeLogReadOptions {
  readonly cursor?: number
  readonly limit?: number
  readonly stream?: ComputeLogStream
}

export interface PublishComputeJobOptions {
  readonly overwriteExisting?: boolean
}

export interface ComputePort {
  getAllowedDataRoots(): readonly string[]
  listProviders(actor: ComputeActorContext): Promise<ComputeProvidersResponse>
  getConfig(workspaceId: string): ComputeTrustProfileConfig
  updateConfig(
    actor: ComputeActorContext,
    input: UpdateComputeConfigRequest,
  ): ComputeTrustProfileConfig
  submitJob(
    actor: ComputeActorContext,
    spec: ComputeJobSpecInput,
    options?: SubmitComputeJobOptions,
  ): Promise<SubmitComputeJobResponse>
  listJobs(
    actor: ComputeActorContext,
    query?: ListComputeJobsQuery,
  ): ListComputeJobsResponse
  getJob(
    actor: ComputeActorContext,
    jobId: string,
  ): GetComputeJobResponse
  getJobLogs(
    actor: ComputeActorContext,
    jobId: string,
    options?: ComputeLogReadOptions,
  ): Promise<ComputeJobLogBatch>
  cancelJob(
    actor: ComputeActorContext,
    jobId: string,
  ): Promise<CancelComputeJobResponse>
  publishJob(
    actor: ComputeActorContext,
    jobId: string,
    options?: PublishComputeJobOptions,
  ): Promise<PublishComputeJobResponse>
  recoverOrphanedJobs(): Promise<OrphanRecoveryReport>
  close(): Promise<void>
}

export const COMPUTE_PORT = createPortToken<ComputePort>('compute.service', {
  owner: 'compute',
  description: 'Unified persistent Compute Job runtime (Trusted SQL, Local uv/Python, Isolated Container)',
})
