export {
  COMPUTE_MODULE_METADATA,
  createComputeModule,
  type CreateComputeModuleOptions,
} from './module.ts'
export {
  COMPUTE_PORT,
  type ComputeActorContext,
  type ComputeLogReadOptions,
  type ComputePort,
  type OrphanRecoveryReport,
  type PublishComputeJobOptions,
  type SubmitComputeJobOptions,
} from './ports.ts'
export {
  AUTHORIZED_COMPUTE_ROLE_CODES,
  ComputeError,
  DEFAULT_MAX_RETAINED_ATTEMPTS,
  evictFinishedAttempts,
  hasControlCharacters,
  validateUvBinary,
  type AuthorizedInputFile,
  type ComputeCollectedOutputs,
  type ComputeErrorStatus,
  type ComputeExecutionContext,
  type ComputeExecutionHandle,
  type ComputeExecutionStatus,
  type ComputeProvider,
} from './domain/compute-provider.ts'
export {
  buildSanitizedComputeEnv,
  isForbiddenComputeEnvKey,
} from './domain/env-sanitizer.ts'
export {
  resolveContainedOutputFile,
  resolveContainedPath,
  verifyJobOutputs,
  type JobOutputVerificationOutcome,
  type ResolveContainedPathOptions,
  type VerifiedAssetBinding,
  type VerifiedOutputFile,
} from './infra/output-verifier.ts'
export {
  ComputeService,
  type ComputeServiceOptions,
} from './application/compute-service.ts'
export {
  DOCLING_PARSER_INLINE_SCRIPT,
  buildDoclingParseJobSpec,
  checkDoclingAvailability,
  submitDoclingParseJob,
  type DoclingAvailabilityResult,
  type DoclingParseJobInput,
} from './application/docling-parser-job.ts'
export {
  ComputeRepository,
  type ComputeAttemptPatch,
  type ComputeJobLeaseRecord,
  type ComputeJobStatePatch,
} from './infra/compute-repository.ts'
export {
  TrustedSqlProvider,
  validateTrustedTransformSql,
  type TrustedSqlProviderOptions,
} from './infra/trusted-sql-provider.ts'
export {
  LocalUvProcessProvider,
  type LocalUvProcessProviderOptions,
} from './infra/local-uv-provider.ts'
export {
  ContainerIsolatedProvider,
  buildContainerRunArgs,
  type BuildContainerRunArgsOptions,
  type BuiltContainerInvocation,
  type ContainerCommandResult,
  type ContainerCommandRunner,
  type ContainerIsolatedProviderOptions,
} from './infra/container-isolated-provider.ts'
export {
  COMBINED_LOG_FILENAME,
  appendComputeLogChunk,
  combinedLogPath,
  readComputeJobLogs,
  type LogRecordLine,
} from './infra/log-reader.ts'
export {
  createComputeRouter,
  type ComputeRouterDeps,
} from './http/routes.ts'
