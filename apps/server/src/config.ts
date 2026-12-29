import { readDiseasePackDevDirectories, type DiseasePackDevDirectories, readDiseasePackTrustStore, type DiseasePackTrustStore } from './modules/clinical-evidence/index.ts'
import { existsSync, readFileSync } from 'node:fs'
import { isIPv6 } from 'node:net'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { parseEnv } from 'node:util'
import { z } from 'zod'
import { modelUsagePolicyConfigSchema, type ModelUsagePolicyConfig } from '@clinmesh/contracts/model-usage'
import { modelPricingConfigSchema, type ModelPricingConfig } from '@clinmesh/contracts/model-pricing'
import {
  medicalSpatialRuntimeConfigSchema,
  parseMedicalSpatialWorkerArgsEnv,
  type MedicalSpatialRuntimeConfig,
} from '@clinmesh/contracts/medical-spatial'
import type { RuntimeMedicalSpatialOptions } from './optional-plugin-ports.ts'
import { sambertVoiceIdSchema } from './infrastructure/voice/bailian-voices.ts'
import type { ServerVoiceConfig } from './infrastructure/voice/bailian-voice-config.ts'
import {
  RuntimeAssemblyStore,
  WorldModeBootError,
  DEFAULT_SANDBOX_MASTER_KEY_FILENAME,
  DEFAULT_SERVER_CREDENTIALS_FILENAME,
  demoProfileIdSchema,
  isServerDevelopmentMode,
  resolveSandboxMasterKeySelection,
  type DemoProfileId,
  type ModuleWorld,
  type RuntimeAssemblyProfile,
  type TelemetryLogLevel,
} from './kernel/index.ts'
import type { GuidelineDeploymentPolicy } from './modules/cds/index.ts'
import type { LaunchConfig } from './modules/identity/index.ts'
import type { ReferenceDatabaseVerifyMode } from './infrastructure/sqlite/reference-database.ts'
import { isInMemorySqlitePath } from './infrastructure/sqlite/database.ts'
import { parseAllowPrivateHostsEnv } from './infrastructure/agents/byok-ssrf-guard.ts'
import {
  parseIntegrationProbeEndpointsEnv,
  parseOnPremLlmEndpointsEnv,
  parseOnPremRecognitionEndpointsEnv,
  parseOnPremSpeechEndpointsEnv,
} from './kernel/deployment-policy.ts'
import { developmentDatabasePath, isLocalDevelopmentListener, loadDevelopmentBootstrap } from './development-bootstrap.ts'
import {
  DEFAULT_VOICE_RATE_LIMIT_CONFIG,
  type VoiceRateLimitConfig,
} from './infrastructure/voice/voice-rate-limiter.ts'

function boundedPositiveIntEnv(defaultValue: number, min: number, max: number) {
  return z.string()
    .trim()
    .regex(/^\d+$/)
    .default(String(defaultValue))
    .transform(Number)
    .pipe(z.number().int().min(min).max(max))
}

export const guidelineNonCommercialUseSchema = z.enum(['true', 'false']).default('false').transform(value => value === 'true')
export const guidelineDeploymentPolicySchema = z.enum(['default', 'internal-testing']).default('default')
export const guidelineLocalEvaluationSchema = guidelineNonCommercialUseSchema
export const referenceVerifyModeSchema = z.enum(['metadata', 'full']).default('metadata')

const httpUrlSchema = z.url().refine((value) => {
  const protocol = new URL(value).protocol
  return protocol === 'http:' || protocol === 'https:'
}, 'URL must use HTTP or HTTPS')

const launchJwksJsonSchema = z.object({
  keys: z.array(z.record(z.string(), z.unknown())),
})

const startupEnvironmentSchema = z.object({
  CLINMESH_DATABASE_PATH: z.string().trim().min(1).refine(
    value => !isInMemorySqlitePath(value),
    'CLINMESH_DATABASE_PATH cannot use an in-memory SQLite database (:memory:) in server runtime; configure a persistent file path for WAL connection isolation',
  ),
  CLINMESH_RUNTIME_ASSEMBLY_PATH: z.string().trim().min(1).optional(),
  CLINMESH_HOST: z.string().trim().min(1).default('127.0.0.1'),
})

const serverEnvironmentSchema = z.object({
  ...startupEnvironmentSchema.shape,
  CLINMESH_SESSION_DATABASE_PATH: z.string().trim().min(1).refine(value => !isInMemorySqlitePath(value), '会话库必须使用持久化文件路径').optional(),
  CLINMESH_MODEL_CONTROL_PATH: z.string().trim().min(1).optional(),
  CLINMESH_MODEL_PRICING_PATH: z.string().trim().min(1).optional(),
  CLINMESH_AI_API_KEY: z.string().min(1).optional(),
  CLINMESH_AI_BASE_URL: httpUrlSchema.optional(),
  CLINMESH_AI_CONSULTATION_MODEL: z.string().trim().min(1).max(256).optional(),
  CLINMESH_AI_BRIEF_MODEL: z.string().trim().min(1).max(256).optional(),
  CLINMESH_AI_CATALOG_ENRICHMENT_MODEL: z.string().trim().min(1).max(256).optional(),
  CLINMESH_AI_INVESTIGATION_MODEL: z.string().trim().min(1).max(256).optional(),
  CLINMESH_AI_MAX_RESPONSE_BYTES: z.string().regex(/^\d+$/)
    .refine(value => Number(value) >= 1_024 && Number(value) <= 10 * 1_024 * 1_024)
    .default('1048576'),
  CLINMESH_AI_TIMEOUT_MS: z.string().regex(/^\d+$/)
    .refine(value => Number(value) >= 100 && Number(value) <= 10 * 60 * 1_000)
    .optional(),
  CLINMESH_AUTH_SECRET: z.string().min(32),
  CLINMESH_CREDENTIAL_MASTER_KEY: z.string().min(32).optional(),
  CLINMESH_CREDENTIAL_MASTER_KEY_PREVIOUS: z.string().min(32).optional(),
  CLINMESH_CREDENTIALS_PATH: z.string().trim().min(1).optional(),
  CLINMESH_CURSOR_SECRET: z.string().min(32),
  CLINMESH_GUIDELINE_DATABASE_PATH: z.string().trim().min(1).optional(),
  CLINMESH_GUIDELINE_NON_COMMERCIAL_USE: guidelineNonCommercialUseSchema,
  CLINMESH_GUIDELINE_DEPLOYMENT_POLICY: guidelineDeploymentPolicySchema,
  CLINMESH_GUIDELINE_LOCAL_EVALUATION: guidelineLocalEvaluationSchema,
  CLINMESH_DEMO_PASSWORD: z.string().optional(),
  CLINMESH_DEMO_PROFILE: demoProfileIdSchema.optional(),
  CLINMESH_DRG_RULES_DIRECTORY: z.string().trim().min(1).optional(),
  CLINMESH_DRG_RULES_REVIEW_PATH: z.string().trim().min(1).optional(),
  CLINMESH_INBOUND_DEAD_LETTER_RETENTION_DAYS: boundedPositiveIntEnv(30, 1, 3_650),
  CLINMESH_IMAGING_ASSET_DIRECTORY: z.string().trim().min(1).optional(),
  CLINMESH_IMAGING_CATALOG_DIRECTORY: z.string().trim().min(1).optional(),
  CLINMESH_PATHOLOGY_ASSET_DIRECTORY: z.string().trim().min(1).optional(),
  CLINMESH_PATHOLOGY_CATALOG_DIRECTORY: z.string().trim().min(1).optional(),
  CLINMESH_MEDICAL_SPATIAL_ROOT: z.string().trim().min(1).optional(),
  CLINMESH_MEDICAL_SPATIAL_SERVER_ENTRY: z.string().trim().min(1).optional(),
  CLINMESH_MEDICAL_SPATIAL_WEB_DIR: z.string().trim().min(1).optional(),
  CLINMESH_MEDICAL_SPATIAL_WORKER_COMMAND: z.string().trim().min(1).optional(),
  CLINMESH_MEDICAL_SPATIAL_WORKER_ARGS: z.string().trim().min(1).optional(),
  CLINMESH_MEDICAL_SPATIAL_WORKSPACE_DIR: z.string().trim().min(1).optional(),
  CLINMESH_LOCAL_CLI_PROVIDERS: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  CLINMESH_INTEGRATION_PROBE_ENDPOINTS: z.string().trim().optional(),
  CLINMESH_LLM_ALLOW_PRIVATE_HOSTS: z.string().trim().optional(),
  CLINMESH_ON_PREM_LLM_ENDPOINTS: z.string().trim().optional(),
  CLINMESH_ON_PREM_RECOGNITION_ENDPOINTS: z.string().trim().optional(),
  CLINMESH_ON_PREM_SPEECH_ENDPOINTS: z.string().trim().optional(),
  CLINMESH_LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'silent']).default('info'),
  CLINMESH_METRICS_ENABLED: z.enum(['true', 'false']).default('true').transform(value => value === 'true'),
  CLINMESH_METRICS_HOST: z.string().trim().min(1).default('127.0.0.1'),
  CLINMESH_METRICS_PORT: z.string()
    .regex(/^\d+$/)
    .default('9464')
    .transform(Number)
    .pipe(z.number().int().min(1).max(65_535)),
  CLINMESH_OTEL_EXPORTER_OTLP_ENABLED: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  CLINMESH_OTEL_EXPORTER_OTLP_ENDPOINT: httpUrlSchema.optional(),
  CLINMESH_OTEL_EXPORTER_OTLP_TIMEOUT_MS: boundedPositiveIntEnv(5_000, 100, 60_000),
  CLINMESH_OTEL_SERVICE_NAME: z.string().trim().min(1).max(128).default('clinmesh-server'),
  CLINMESH_LAUNCH_ISSUERS: z.string().trim().min(1).refine(
    value => value.split(',').map(item => item.trim()).filter(Boolean).length > 0,
    'CLINMESH_LAUNCH_ISSUERS must contain at least one non-empty issuer',
  ).optional(),
  CLINMESH_LAUNCH_AUDIENCE: z.string().trim().min(1).optional(),
  CLINMESH_LAUNCH_JWKS_URL: httpUrlSchema.optional(),
  CLINMESH_LAUNCH_JWKS_FILE: z.string().trim().min(1).optional(),
  CLINMESH_LAUNCH_JWKS_JSON: z.string().trim().min(1).optional(),
  CLINMESH_LAUNCH_PUBLIC_KEY_FILE: z.string().trim().min(1).optional(),
  CLINMESH_LAUNCH_PUBLIC_KEY_KID: z.string().trim().min(1).optional(),
  CLINMESH_LAUNCH_PUBLIC_KEY_ALG: z.enum(['RS256', 'ES256']).optional(),
  CLINMESH_LAUNCH_ALLOW_HMAC_DEGRADED: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  CLINMESH_LAUNCH_HMAC_SECRET: z.string().trim().min(32).optional(),
  CLINMESH_LAUNCH_HMAC_SECRET_FILE: z.string().trim().min(1).optional(),
  CLINMESH_LAUNCH_FRAME_ANCESTORS: z.string().trim().min(1).optional(),
  CLINMESH_LAUNCH_TRUST_PROXY: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  CLINMESH_LAUNCH_CLOCK_TOLERANCE_SECONDS: z.string()
    .trim()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.number().int().min(0).max(5))
    .optional(),
  CLINMESH_PORT: z.string()
    .regex(/^\d+$/)
    .default('51868')
    .transform(Number)
    .pipe(z.number().int().min(1).max(65_535)),
  CLINMESH_PUBLIC_ORIGIN: z.url().optional(),
  CLINMESH_REFERENCE_DATABASE_PATH: z.string().trim().min(1).optional(),
  CLINMESH_REFERENCE_RELEASE_ID: z.string().trim().min(1).max(256).optional(),
  CLINMESH_REFERENCE_VERIFY_MODE: referenceVerifyModeSchema,
  CLINMESH_TRUSTED_ORIGINS: z.string().trim().min(1).optional(),
  CLINMESH_WEB_ROOT: z.string().trim().min(1).optional(),
  CLINMESH_PATIENT_ROOT: z.string().trim().min(1).optional(),
  CLINMESH_VOICE_ENV_FILE: z.string().trim().min(1).optional(),
  CLINMESH_VOICE_STT_MAX_CONCURRENT_PER_USER: boundedPositiveIntEnv(
    DEFAULT_VOICE_RATE_LIMIT_CONFIG.sttMaxConcurrentPerUser,
    1,
    1_000,
  ),
  CLINMESH_VOICE_STT_MAX_CONCURRENT_GLOBAL: boundedPositiveIntEnv(
    DEFAULT_VOICE_RATE_LIMIT_CONFIG.sttMaxConcurrentGlobal,
    1,
    10_000,
  ),
  CLINMESH_VOICE_STT_IDLE_TIMEOUT_MS: boundedPositiveIntEnv(
    DEFAULT_VOICE_RATE_LIMIT_CONFIG.sttIdleTimeoutMs,
    100,
    10 * 60 * 1_000,
  ),
  CLINMESH_VOICE_STT_MAX_CONTROL_PER_MIN: boundedPositiveIntEnv(
    DEFAULT_VOICE_RATE_LIMIT_CONFIG.sttMaxControlPerMin,
    1,
    6_000,
  ),
  CLINMESH_VOICE_STT_CONTROL_BURST: boundedPositiveIntEnv(
    DEFAULT_VOICE_RATE_LIMIT_CONFIG.sttControlBurst,
    1,
    1_000,
  ),
  CLINMESH_VOICE_STT_MAX_AUDIO_BYTES_PER_SEC: boundedPositiveIntEnv(
    DEFAULT_VOICE_RATE_LIMIT_CONFIG.sttMaxAudioBytesPerSec,
    1_024,
    10 * 1_024 * 1_024,
  ),
  CLINMESH_VOICE_STT_AUDIO_BURST_BYTES: boundedPositiveIntEnv(
    DEFAULT_VOICE_RATE_LIMIT_CONFIG.sttAudioBurstBytes,
    1_024,
    20 * 1_024 * 1_024,
  ),
  CLINMESH_VOICE_STT_MAX_AUDIO_FRAMES_PER_SEC: boundedPositiveIntEnv(
    DEFAULT_VOICE_RATE_LIMIT_CONFIG.sttMaxAudioFramesPerSec,
    1,
    10_000,
  ),
  CLINMESH_VOICE_STT_AUDIO_BURST_FRAMES: boundedPositiveIntEnv(
    DEFAULT_VOICE_RATE_LIMIT_CONFIG.sttAudioBurstFrames,
    1,
    20_000,
  ),
  CLINMESH_VOICE_TTS_MAX_CONCURRENT_PER_USER: boundedPositiveIntEnv(
    DEFAULT_VOICE_RATE_LIMIT_CONFIG.ttsMaxConcurrentPerUser,
    1,
    1_000,
  ),
  CLINMESH_VOICE_TTS_MAX_CONCURRENT_GLOBAL: boundedPositiveIntEnv(
    DEFAULT_VOICE_RATE_LIMIT_CONFIG.ttsMaxConcurrentGlobal,
    1,
    10_000,
  ),
  CLINMESH_VOICE_TTS_MAX_REQUESTS_PER_MIN_PER_USER: boundedPositiveIntEnv(
    DEFAULT_VOICE_RATE_LIMIT_CONFIG.ttsMaxRequestsPerMinPerUser,
    1,
    6_000,
  ),
  CLINMESH_VOICE_TTS_MAX_REQUESTS_PER_MIN_GLOBAL: boundedPositiveIntEnv(
    DEFAULT_VOICE_RATE_LIMIT_CONFIG.ttsMaxRequestsPerMinGlobal,
    1,
    60_000,
  ),
  CLINMESH_VOICE_STT_PROVIDER: z.enum(['bailian', 'funasr', 'disabled']).optional(),
  CLINMESH_VOICE_TTS_PROVIDER: z.enum(['bailian', 'cosyvoice', 'disabled']).optional(),
  CLINMESH_VOICE_STT_ENDPOINT_ID: z.string().trim().min(1).max(128).optional(),
  CLINMESH_VOICE_TTS_ENDPOINT_ID: z.string().trim().min(1).max(128).optional(),
  CLINMESH_VOICE_STT_TOKEN: z.string().trim().min(1).max(512).regex(/^[^\r\n]+$/).optional(),
  CLINMESH_VOICE_TTS_TOKEN: z.string().trim().min(1).max(512).regex(/^[^\r\n]+$/).optional(),
  CLINMESH_VOICE_UPSTREAM_TIMEOUT_MS: boundedPositiveIntEnv(30_000, 100, 120_000),
  CLINMESH_VOICE_FINISH_TIMEOUT_MS: boundedPositiveIntEnv(5_000, 50, 10_000),
  CLINMESH_VOICE_FILE_TRIAL: z.enum(['true', 'false']).optional(),
  CLINMESH_PREVISIT_TRIAL_ENTRY: z.enum(['true', 'false']).optional(),
  BAILIAN_TOKEN: z.string().trim().min(1).optional(),
  'BAILIAN-TOKEN': z.string().trim().min(1).optional(),
  DASHSCOPE_API_KEY: z.string().trim().min(1).optional(),
  bailian_api_key: z.string().trim().min(1).optional(),
  BAILIAN_WORKSPACE: z.string().trim().min(1).optional(),
  BAILIAN_VOICE_WS_URL: z.url().optional(),
  BAILIAN_TTS_VOICE: sambertVoiceIdSchema.optional(),
}).superRefine((environment, context) => {
  if ((environment.CLINMESH_DRG_RULES_DIRECTORY === undefined) !== (environment.CLINMESH_DRG_RULES_REVIEW_PATH === undefined)) {
    context.addIssue({ code: 'custom', path: ['CLINMESH_DRG_RULES_REVIEW_PATH'],
      message: 'DRG runtime rules require both a package directory and an explicit review file' })
  }
  const values = [
    environment.CLINMESH_AI_API_KEY,
    environment.CLINMESH_AI_BASE_URL,
    environment.CLINMESH_AI_BRIEF_MODEL,
    environment.CLINMESH_AI_INVESTIGATION_MODEL,
  ]
  if ((values.some(value => value !== undefined) || environment.CLINMESH_AI_CONSULTATION_MODEL !== undefined) && values.some(value => value === undefined)) {
    context.addIssue({
      code: 'custom',
      message: 'AI base URL, API key, Brief model, and Investigation model must be configured together',
      path: ['CLINMESH_AI_BASE_URL'],
    })
  }
  if (environment.CLINMESH_METRICS_ENABLED && environment.CLINMESH_METRICS_PORT === environment.CLINMESH_PORT) {
    context.addIssue({
      code: 'custom',
      message: 'CLINMESH_METRICS_PORT must differ from CLINMESH_PORT so /metrics stays isolated from the main business port',
      path: ['CLINMESH_METRICS_PORT'],
    })
  }
  const hasLaunchAsymmetricSource = environment.CLINMESH_LAUNCH_JWKS_URL !== undefined
    || environment.CLINMESH_LAUNCH_JWKS_FILE !== undefined
    || environment.CLINMESH_LAUNCH_JWKS_JSON !== undefined
    || environment.CLINMESH_LAUNCH_PUBLIC_KEY_FILE !== undefined
  if (
    environment.CLINMESH_LAUNCH_ALLOW_HMAC_DEGRADED
    && environment.CLINMESH_LAUNCH_HMAC_SECRET === undefined
    && environment.CLINMESH_LAUNCH_HMAC_SECRET_FILE === undefined
  ) {
    context.addIssue({
      code: 'custom',
      message: 'CLINMESH_LAUNCH_ALLOW_HMAC_DEGRADED=true requires CLINMESH_LAUNCH_HMAC_SECRET or CLINMESH_LAUNCH_HMAC_SECRET_FILE',
      path: ['CLINMESH_LAUNCH_HMAC_SECRET'],
    })
  }
  if (environment.CLINMESH_LAUNCH_JWKS_JSON !== undefined) {
    let parsedJwksRaw: unknown
    try {
      parsedJwksRaw = JSON.parse(environment.CLINMESH_LAUNCH_JWKS_JSON)
    } catch {
      context.addIssue({
        code: 'custom',
        message: 'CLINMESH_LAUNCH_JWKS_JSON must be valid JSON containing a JWKS object { "keys": [...] }',
        path: ['CLINMESH_LAUNCH_JWKS_JSON'],
      })
      parsedJwksRaw = undefined
    }
    if (parsedJwksRaw !== undefined && !launchJwksJsonSchema.safeParse(parsedJwksRaw).success) {
      context.addIssue({
        code: 'custom',
        message: 'CLINMESH_LAUNCH_JWKS_JSON must match JWKS schema { "keys": [...] }',
        path: ['CLINMESH_LAUNCH_JWKS_JSON'],
      })
    }
  }
  if ((hasLaunchAsymmetricSource || environment.CLINMESH_LAUNCH_ALLOW_HMAC_DEGRADED) && environment.CLINMESH_LAUNCH_ISSUERS === undefined) {
    context.addIssue({
      code: 'custom',
      message: 'Launch verification keys require CLINMESH_LAUNCH_ISSUERS to specify trusted issuers',
      path: ['CLINMESH_LAUNCH_ISSUERS'],
    })
  }
})

export interface ServerConfig {
  diseasePackDevDirectories?: DiseasePackDevDirectories | undefined
  diseasePackTrustStore: DiseasePackTrustStore
  modelUsageControl?: ModelUsagePolicyConfig
  modelPricing?: ModelPricingConfig
  ai?: {
    apiKey: string
    baseUrl: string
    consultationModel?: string | undefined
    briefModel: string
    catalogEnrichmentModel?: string
    investigationModel: string
    maxResponseBytes: number
    timeoutMs: number
  }
  authBaseUrl: string
  authSecret: string
  credentialMasterKey?: string
  credentialMasterKeyPrevious?: string
  credentialsPath?: string
  cursorSecret: string
  databasePath: string
  sessionDatabasePath?: string
  guidelineDatabasePath: string
  guidelineNonCommercialUse: boolean
  guidelineDeploymentPolicy: GuidelineDeploymentPolicy
  guidelineLocalEvaluation: boolean
  demoPassword?: string
  demoProfile?: DemoProfileId
  runtimeAssemblyPath?: string
  drgRulesDirectory?: string
  drgRulesReviewPath?: string
  hostname: string
  inboundDeadLetterRetentionDays: number
  imagingAssetDirectory: string
  imagingCatalogDirectory: string
  launch?: LaunchConfig
  pathologyAssetDirectory: string
  pathologyCatalogDirectory: string
  medicalSpatial?: RuntimeMedicalSpatialOptions
  localCliProvidersEnabled: boolean
  integrationProbeEndpoints: string[]
  llmAllowPrivateHosts: string[]
  onPremLlmEndpoints: string[]
  onPremRecognitionEndpoints: string[]
  onPremSpeechEndpoints: string[]
  metrics: {
    enabled: boolean
    hostname: string
    port: number
  }
  port: number
  referenceDatabasePath?: string
  referenceReleaseId?: string
  referenceVerifyMode: ReferenceDatabaseVerifyMode
  telemetry: {
    logLevel: TelemetryLogLevel
    otlp: {
      enabled: boolean
      endpoint?: string
      timeoutMs: number
    }
    serviceName: string
  }
  trustedOrigins: string[]
  voice?: ServerVoiceConfig
  voiceLimits: VoiceRateLimitConfig
  previsitTrialEntry?: boolean | undefined
  webRoot?: string
  patientRoot?: string
}

/** 影像素材的默认位置：清单随仓库提交于 `data/imaging/`，像素安装在不进入版本库的 `.data` 下。 */
export const defaultImagingCatalogDirectory = resolve(import.meta.dirname, '../../../data/imaging')
export const defaultImagingAssetDirectory = resolve(import.meta.dirname, '../../../.data/imaging-assets')
/** 病理切片素材包与放射分开：清单目录与素材目录各自独立，安装、修复与备份互不影响。 */
export const defaultPathologyCatalogDirectory = resolve(import.meta.dirname, '../../../data/pathology')
export const defaultPathologyAssetDirectory = resolve(import.meta.dirname, '../../../.data/pathology-assets')
export const defaultGuidelineDatabasePath = resolve(import.meta.dirname, '../../../.data/clinmesh-guidelines.sqlite')

function findWorkspaceRoot(startDirectory: string): string | undefined {
  let directory = resolve(startDirectory)
  while (true) {
    if (existsSync(join(directory, 'pnpm-workspace.yaml'))) return directory

    const parent = dirname(directory)
    if (parent === directory) return undefined
    directory = parent
  }
}

function findWorkspaceLockedReferenceReleaseId(startDirectory: string): string | undefined {
  const workspaceRoot = findWorkspaceRoot(startDirectory)
  if (workspaceRoot === undefined) return undefined
  const lockFile = join(workspaceRoot, 'data/manifests/reference-data.lock.json')
  if (!existsSync(lockFile)) return undefined
  try {
    const lock = JSON.parse(readFileSync(lockFile, 'utf8')) as {
      compositeRelease?: { releaseId?: unknown }
    }
    const releaseId = lock.compositeRelease?.releaseId
    return typeof releaseId === 'string' && releaseId.length > 0 ? releaseId : undefined
  } catch {
    return undefined
  }
}

export function readServerEnvironment(
  environment: NodeJS.ProcessEnv,
  startDirectory = process.cwd(),
): NodeJS.ProcessEnv {
  const workspaceRoot = findWorkspaceRoot(startDirectory)
  if (workspaceRoot === undefined) return environment
  const environmentFile = join(workspaceRoot, '.env')
  if (!existsSync(environmentFile)) return environment

  const fromFile: NodeJS.ProcessEnv = parseEnv(readFileSync(environmentFile, 'utf8'))
  const environmentDirectory = dirname(environmentFile)
  for (const name of [
    'CLINMESH_CREDENTIALS_PATH',
    'CLINMESH_DATABASE_PATH',
    'CLINMESH_SESSION_DATABASE_PATH',
    'CLINMESH_DRG_RULES_DIRECTORY',
    'CLINMESH_DRG_RULES_REVIEW_PATH',
    'CLINMESH_MODEL_CONTROL_PATH',
    'CLINMESH_MODEL_PRICING_PATH',
    'CLINMESH_GUIDELINE_DATABASE_PATH',
    'CLINMESH_IMAGING_ASSET_DIRECTORY',
    'CLINMESH_IMAGING_CATALOG_DIRECTORY',
    'CLINMESH_LAUNCH_HMAC_SECRET_FILE',
    'CLINMESH_LAUNCH_JWKS_FILE',
    'CLINMESH_LAUNCH_PUBLIC_KEY_FILE',
    'CLINMESH_PATHOLOGY_ASSET_DIRECTORY',
    'CLINMESH_PATHOLOGY_CATALOG_DIRECTORY',
    'CLINMESH_MEDICAL_SPATIAL_ROOT',
    'CLINMESH_MEDICAL_SPATIAL_SERVER_ENTRY',
    'CLINMESH_MEDICAL_SPATIAL_WEB_DIR',
    'CLINMESH_MEDICAL_SPATIAL_WORKSPACE_DIR',
    'CLINMESH_REFERENCE_DATABASE_PATH',
    'CLINMESH_RUNTIME_ASSEMBLY_PATH',
    'CLINMESH_VOICE_ENV_FILE',
    'CLINMESH_WEB_ROOT',
    'CLINMESH_PATIENT_ROOT',
  ] as const) {
    const value = fromFile[name]?.trim()
    if (value && !isAbsolute(value) && (name !== 'CLINMESH_DATABASE_PATH' || !isInMemorySqlitePath(value))) {
      fromFile[name] = resolve(environmentDirectory, value)
    }
  }
  for (const [name, value] of Object.entries(environment)) {
    if (value !== undefined) fromFile[name] = value
  }
  return fromFile
}

function readConfiguredAssemblyProfile(
  parsed: Pick<z.infer<typeof serverEnvironmentSchema>, 'CLINMESH_DATABASE_PATH' | 'CLINMESH_RUNTIME_ASSEMBLY_PATH'>,
  startDirectory: string,
): RuntimeAssemblyProfile | undefined {
  const assemblyPath = parsed.CLINMESH_RUNTIME_ASSEMBLY_PATH !== undefined
    ? resolve(startDirectory, parsed.CLINMESH_RUNTIME_ASSEMBLY_PATH)
    : join(dirname(resolve(startDirectory, parsed.CLINMESH_DATABASE_PATH)), 'runtime-assembly.json')
  if (!existsSync(assemblyPath)) return undefined
  return new RuntimeAssemblyStore({ filePath: assemblyPath }).read()
}

function resolveConfiguredWorldMode(
  parsed: Pick<z.infer<typeof serverEnvironmentSchema>, 'CLINMESH_DATABASE_PATH' | 'CLINMESH_RUNTIME_ASSEMBLY_PATH'>,
  startDirectory: string,
  explicitWorldMode: ModuleWorld | undefined,
): ModuleWorld {
  if (explicitWorldMode !== undefined) return explicitWorldMode
  return readConfiguredAssemblyProfile(parsed, startDirectory)?.worldMode ?? 'sandbox'
}

function resolveLocalDevDefaultDemoProfile(
  environment: NodeJS.ProcessEnv,
  startupData: Pick<z.infer<typeof serverEnvironmentSchema>, 'CLINMESH_DATABASE_PATH' | 'CLINMESH_RUNTIME_ASSEMBLY_PATH'>,
  startDirectory: string,
): DemoProfileId | undefined {
  if (environment.CLINMESH_DEMO_PROFILE !== undefined) return undefined
  const profile = readConfiguredAssemblyProfile(startupData, startDirectory)
  const worldMode = profile?.worldMode ?? 'sandbox'
  const capabilityScope = profile?.capabilityScope ?? (worldMode === 'live' ? 'specialist-lite' : 'full-hospital')
  if (worldMode !== 'sandbox' || capabilityScope !== 'full-hospital' || profile?.demoProfile !== undefined) {
    return undefined
  }
  return 'm1-outpatient'
}

export function readServerStartupConfig(
  explicitEnvironment: NodeJS.ProcessEnv,
  startDirectory = process.cwd(),
): { config: ServerConfig; environment: NodeJS.ProcessEnv; demoPasswordFile?: string } {
  const environment = readServerEnvironment(explicitEnvironment, startDirectory)
  const workspaceRoot = findWorkspaceRoot(startDirectory)
  if (workspaceRoot === undefined || !isServerDevelopmentMode(environment.NODE_ENV)) {
    return { config: readServerConfig(environment, startDirectory), environment }
  }
  const defaultDatabasePath = join(workspaceRoot, developmentDatabasePath)
  const startup = startupEnvironmentSchema.safeParse({
    ...environment,
    CLINMESH_DATABASE_PATH: environment.CLINMESH_DATABASE_PATH ?? defaultDatabasePath,
  })
  if (!startup.success || !isLocalDevelopmentListener(startup.data.CLINMESH_HOST)) {
    return { config: readServerConfig(environment, startDirectory), environment }
  }
  const defaultDevDemoProfile = resolveLocalDevDefaultDemoProfile(environment, startup.data, startDirectory)
  const required = [
    'CLINMESH_AUTH_SECRET', 'CLINMESH_CURSOR_SECRET', 'CLINMESH_CREDENTIAL_MASTER_KEY',
    'CLINMESH_DATABASE_PATH', 'CLINMESH_DEMO_PASSWORD',
  ] as const
  // Older sandboxes keep their existing credential-store key, while sandboxes whose encrypted
  // credentials match .data/development.env must not be shadowed by a stray .dev-credential-master-key.
  const dataDir = dirname(resolve(startDirectory, startup.data.CLINMESH_DATABASE_PATH))
  const legacyKey = join(dataDir, DEFAULT_SANDBOX_MASTER_KEY_FILENAME)
  const credentialsPath = environment.CLINMESH_CREDENTIALS_PATH?.trim()
    ? resolve(startDirectory, environment.CLINMESH_CREDENTIALS_PATH.trim())
    : join(dataDir, DEFAULT_SERVER_CREDENTIALS_FILENAME)
  const sandboxKeySelection = resolveSandboxMasterKeySelection({
    runtimeDataDir: dataDir,
    filePath: credentialsPath,
    allowGenerate: false,
  })
  const withholdDevMasterKey = sandboxKeySelection.mismatchExpectedVersion !== undefined
    || (existsSync(legacyKey)
      && (sandboxKeySelection.source === 'legacy-key-file' || sandboxKeySelection.source === undefined))
  const missing = required.filter(key => environment[key] === undefined
    && (key !== 'CLINMESH_CREDENTIAL_MASTER_KEY' || !withholdDevMasterKey))
  if (missing.length === 0 || resolveConfiguredWorldMode(startup.data, startDirectory, undefined) !== 'sandbox') {
    const config = readServerConfig(environment, startDirectory)
    return {
      config: defaultDevDemoProfile === undefined ? config : { ...config, demoProfile: defaultDevDemoProfile },
      environment,
    }
  }

  const path = join(workspaceRoot, '.data/development.env')
  const persisted = loadDevelopmentBootstrap(path)
  const effectiveEnvironment = { ...environment }
  for (const key of missing) {
    effectiveEnvironment[key] = key === 'CLINMESH_DATABASE_PATH' ? defaultDatabasePath : persisted[key]
  }
  const config = readServerConfig(effectiveEnvironment, startDirectory)
  return {
    config: defaultDevDemoProfile === undefined ? config : { ...config, demoProfile: defaultDevDemoProfile },
    environment: effectiveEnvironment,
    ...(missing.includes('CLINMESH_DEMO_PASSWORD') ? { demoPasswordFile: path } : {}),
  }
}

export function readServerConfig(
  environment: NodeJS.ProcessEnv,
  startDirectory: string = process.cwd(),
  options: { readonly worldMode?: ModuleWorld } = {},
): ServerConfig {
  const parsed = serverEnvironmentSchema.parse(environment)
  const configuredProfile = options.worldMode === undefined
    ? readConfiguredAssemblyProfile(parsed, startDirectory)
    : undefined
  const worldMode = options.worldMode ?? configuredProfile?.worldMode ?? 'sandbox'
  const capabilityScope = configuredProfile?.capabilityScope ?? (worldMode === 'live' ? 'specialist-lite' : 'full-hospital')
  const resolvedDemoProfile = parsed.CLINMESH_DEMO_PROFILE ?? configuredProfile?.demoProfile
  if (
    resolvedDemoProfile === 'm1-outpatient'
    && (worldMode !== 'sandbox' || capabilityScope !== 'full-hospital')
  ) {
    throw new RangeError(
      `DEMO_PROFILE_REQUIRES_SANDBOX_FULL_HOSPITAL: CLINMESH_DEMO_PROFILE="m1-outpatient" requires worldMode "sandbox" and capabilityScope "full-hospital" (got worldMode="${worldMode}", capabilityScope="${capabilityScope}")`,
    )
  }
  let demoPassword: string | undefined
  if (worldMode === 'live') {
    if (
      Object.prototype.hasOwnProperty.call(environment, 'CLINMESH_DEMO_PASSWORD')
      && environment.CLINMESH_DEMO_PASSWORD !== undefined
    ) {
      throw new WorldModeBootError(
        'LIVE_DEMO_PASSWORD_FORBIDDEN',
        '真实世界（live）禁止配置 CLINMESH_DEMO_PASSWORD 环境变量',
        {
          configuredWorldMode: 'live',
          databaseWorldModes: [],
        },
      )
    }
  } else {
    demoPassword = z.string().min(12).parse(parsed.CLINMESH_DEMO_PASSWORD)
  }
  const referenceReleaseId = parsed.CLINMESH_REFERENCE_RELEASE_ID
    ?? findWorkspaceLockedReferenceReleaseId(startDirectory)
  const urlHost = isIPv6(parsed.CLINMESH_HOST) ? `[${parsed.CLINMESH_HOST}]` : parsed.CLINMESH_HOST
  const authBaseUrl = parsed.CLINMESH_PUBLIC_ORIGIN ?? `http://${urlHost}:${parsed.CLINMESH_PORT}`
  const defaultTrustedOrigins = [authBaseUrl]
  if (parsed.CLINMESH_PUBLIC_ORIGIN === undefined && parsed.CLINMESH_HOST === '127.0.0.1') {
    defaultTrustedOrigins.push('http://127.0.0.1:51888')
  }
  const trustedOrigins = parsed.CLINMESH_TRUSTED_ORIGINS === undefined
    ? defaultTrustedOrigins
    : parsed.CLINMESH_TRUSTED_ORIGINS.split(',').map(origin => z.url().parse(origin.trim()))

  // Optional external env file for local voice credentials (e.g., CLINMESH_VOICE_ENV_FILE).
  let voiceEnvOverrides: Record<string, string | undefined> = {}
  if (parsed.CLINMESH_VOICE_ENV_FILE !== undefined) {
    const voiceEnvPath = resolve(startDirectory, parsed.CLINMESH_VOICE_ENV_FILE)
    if (existsSync(voiceEnvPath)) {
      voiceEnvOverrides = parseEnv(readFileSync(voiceEnvPath, 'utf8'))
    }
  }
  const bailianToken = parsed.BAILIAN_TOKEN
    ?? parsed['BAILIAN-TOKEN']
    ?? parsed.DASHSCOPE_API_KEY
    ?? parsed.bailian_api_key
    ?? voiceEnvOverrides.BAILIAN_TOKEN?.trim()
    ?? voiceEnvOverrides['BAILIAN-TOKEN']?.trim()
    ?? voiceEnvOverrides.DASHSCOPE_API_KEY?.trim()
    ?? voiceEnvOverrides.bailian_api_key?.trim()
  const bailianWorkspace = parsed.BAILIAN_WORKSPACE ?? voiceEnvOverrides.BAILIAN_WORKSPACE?.trim()
  const bailianWsUrl = parsed.BAILIAN_VOICE_WS_URL ?? voiceEnvOverrides.BAILIAN_VOICE_WS_URL?.trim()
  const defaultVoice = parsed.BAILIAN_TTS_VOICE
  const hasVoiceConfig = Boolean(bailianToken || bailianWorkspace || bailianWsUrl || defaultVoice
    || parsed.CLINMESH_VOICE_FILE_TRIAL === 'true' || parsed.CLINMESH_VOICE_STT_PROVIDER || parsed.CLINMESH_VOICE_TTS_PROVIDER)

  const launchIssuers = parsed.CLINMESH_LAUNCH_ISSUERS === undefined
    ? []
    : parsed.CLINMESH_LAUNCH_ISSUERS.split(',').map(item => item.trim()).filter(Boolean)
  const launchFrameAncestors = parsed.CLINMESH_LAUNCH_FRAME_ANCESTORS === undefined
    ? []
    : parsed.CLINMESH_LAUNCH_FRAME_ANCESTORS.split(',').map(item => item.trim()).filter(Boolean)
  const hasLaunchConfig = launchIssuers.length > 0
    || parsed.CLINMESH_LAUNCH_JWKS_URL !== undefined
    || parsed.CLINMESH_LAUNCH_JWKS_FILE !== undefined
    || parsed.CLINMESH_LAUNCH_JWKS_JSON !== undefined
    || parsed.CLINMESH_LAUNCH_PUBLIC_KEY_FILE !== undefined
    || parsed.CLINMESH_LAUNCH_ALLOW_HMAC_DEGRADED
    || launchFrameAncestors.length > 0
  const launchConfig: LaunchConfig | undefined = hasLaunchConfig
    ? {
        allowedIssuers: launchIssuers,
        audience: parsed.CLINMESH_LAUNCH_AUDIENCE ?? authBaseUrl,
        ...(parsed.CLINMESH_LAUNCH_CLOCK_TOLERANCE_SECONDS === undefined
          ? {}
          : { clockToleranceSeconds: parsed.CLINMESH_LAUNCH_CLOCK_TOLERANCE_SECONDS }),
        ...(parsed.CLINMESH_LAUNCH_JWKS_URL === undefined
          ? {}
          : { jwksUrl: parsed.CLINMESH_LAUNCH_JWKS_URL }),
        ...(parsed.CLINMESH_LAUNCH_JWKS_FILE === undefined
          ? {}
          : { jwksFilePath: resolve(startDirectory, parsed.CLINMESH_LAUNCH_JWKS_FILE) }),
        ...(parsed.CLINMESH_LAUNCH_JWKS_JSON === undefined
          ? {}
          : { jwks: launchJwksJsonSchema.parse(JSON.parse(parsed.CLINMESH_LAUNCH_JWKS_JSON)) as NonNullable<LaunchConfig['jwks']> }),
        ...(parsed.CLINMESH_LAUNCH_PUBLIC_KEY_FILE === undefined
          ? {}
          : {
              publicKeys: [{
                ...(parsed.CLINMESH_LAUNCH_PUBLIC_KEY_KID === undefined
                  ? {}
                  : { kid: parsed.CLINMESH_LAUNCH_PUBLIC_KEY_KID }),
                ...(parsed.CLINMESH_LAUNCH_PUBLIC_KEY_ALG === undefined
                  ? {}
                  : { alg: parsed.CLINMESH_LAUNCH_PUBLIC_KEY_ALG }),
                key: readFileSync(resolve(startDirectory, parsed.CLINMESH_LAUNCH_PUBLIC_KEY_FILE), 'utf8'),
              }],
            }),
        ...(parsed.CLINMESH_LAUNCH_ALLOW_HMAC_DEGRADED
          ? {
              allowHmacDegraded: true,
              ...(parsed.CLINMESH_LAUNCH_HMAC_SECRET === undefined
                ? {}
                : { hmacSecret: parsed.CLINMESH_LAUNCH_HMAC_SECRET }),
              ...(parsed.CLINMESH_LAUNCH_HMAC_SECRET_FILE === undefined
                ? {}
                : { hmacSecretFilePath: resolve(startDirectory, parsed.CLINMESH_LAUNCH_HMAC_SECRET_FILE) }),
            }
          : {}),
        ...(launchFrameAncestors.length === 0 ? {} : { frameAncestors: launchFrameAncestors }),
        ...(parsed.CLINMESH_LAUNCH_TRUST_PROXY ? { trustProxy: true } : {}),
      }
    : undefined

  const parsedMedicalSpatialWorkerArgs = parseMedicalSpatialWorkerArgsEnv(
    parsed.CLINMESH_MEDICAL_SPATIAL_WORKER_ARGS,
  )
  const hasMedicalSpatialConfig = parsed.CLINMESH_MEDICAL_SPATIAL_ROOT !== undefined
    || parsed.CLINMESH_MEDICAL_SPATIAL_SERVER_ENTRY !== undefined
    || parsed.CLINMESH_MEDICAL_SPATIAL_WEB_DIR !== undefined
    || parsed.CLINMESH_MEDICAL_SPATIAL_WORKER_COMMAND !== undefined
    || parsedMedicalSpatialWorkerArgs !== undefined
    || parsed.CLINMESH_MEDICAL_SPATIAL_WORKSPACE_DIR !== undefined
  const medicalSpatialConfig: MedicalSpatialRuntimeConfig | undefined = hasMedicalSpatialConfig
    ? medicalSpatialRuntimeConfigSchema.parse({
        ...(parsed.CLINMESH_MEDICAL_SPATIAL_ROOT === undefined ? {} : { root: resolve(startDirectory, parsed.CLINMESH_MEDICAL_SPATIAL_ROOT) }),
        ...(parsed.CLINMESH_MEDICAL_SPATIAL_SERVER_ENTRY === undefined ? {} : { serverEntry: resolve(startDirectory, parsed.CLINMESH_MEDICAL_SPATIAL_SERVER_ENTRY) }),
        ...(parsed.CLINMESH_MEDICAL_SPATIAL_WEB_DIR === undefined ? {} : { webDir: resolve(startDirectory, parsed.CLINMESH_MEDICAL_SPATIAL_WEB_DIR) }),
        ...(parsed.CLINMESH_MEDICAL_SPATIAL_WORKER_COMMAND === undefined ? {} : { workerCommand: parsed.CLINMESH_MEDICAL_SPATIAL_WORKER_COMMAND }),
        ...(parsedMedicalSpatialWorkerArgs === undefined ? {} : { workerArgs: parsedMedicalSpatialWorkerArgs }),
        ...(parsed.CLINMESH_MEDICAL_SPATIAL_WORKSPACE_DIR === undefined ? {} : { workspaceDir: resolve(startDirectory, parsed.CLINMESH_MEDICAL_SPATIAL_WORKSPACE_DIR) }),
      })
    : undefined

  return {
    diseasePackDevDirectories: readDiseasePackDevDirectories(environment, startDirectory),
    diseasePackTrustStore: readDiseasePackTrustStore(environment, startDirectory),
    ...(parsed.CLINMESH_MODEL_PRICING_PATH === undefined ? {} : {
      modelPricing: modelPricingConfigSchema.parse(JSON.parse(readFileSync(resolve(startDirectory, parsed.CLINMESH_MODEL_PRICING_PATH), 'utf8'))),
    }),
    ...(parsed.CLINMESH_MODEL_CONTROL_PATH === undefined ? {} : {
      modelUsageControl: modelUsagePolicyConfigSchema.parse(JSON.parse(readFileSync(resolve(startDirectory, parsed.CLINMESH_MODEL_CONTROL_PATH), 'utf8'))),
    }),
    ...(parsed.CLINMESH_AI_BASE_URL === undefined
      ? {}
      : {
          ai: {
            apiKey: parsed.CLINMESH_AI_API_KEY!,
            baseUrl: parsed.CLINMESH_AI_BASE_URL,
            consultationModel: parsed.CLINMESH_AI_CONSULTATION_MODEL,
            briefModel: parsed.CLINMESH_AI_BRIEF_MODEL!,
            ...(parsed.CLINMESH_AI_CATALOG_ENRICHMENT_MODEL === undefined
              ? {}
              : { catalogEnrichmentModel: parsed.CLINMESH_AI_CATALOG_ENRICHMENT_MODEL }),
            investigationModel: parsed.CLINMESH_AI_INVESTIGATION_MODEL!,
            maxResponseBytes: Number(parsed.CLINMESH_AI_MAX_RESPONSE_BYTES),
            timeoutMs: Number(parsed.CLINMESH_AI_TIMEOUT_MS ?? 60_000),
          },
        }),
    authBaseUrl,
    authSecret: parsed.CLINMESH_AUTH_SECRET,
    ...(parsed.CLINMESH_CREDENTIAL_MASTER_KEY === undefined ? {} : { credentialMasterKey: parsed.CLINMESH_CREDENTIAL_MASTER_KEY }),
    ...(parsed.CLINMESH_CREDENTIAL_MASTER_KEY_PREVIOUS === undefined ? {} : { credentialMasterKeyPrevious: parsed.CLINMESH_CREDENTIAL_MASTER_KEY_PREVIOUS }),
    ...(parsed.CLINMESH_CREDENTIALS_PATH === undefined ? {} : { credentialsPath: parsed.CLINMESH_CREDENTIALS_PATH }),
    cursorSecret: parsed.CLINMESH_CURSOR_SECRET,
    databasePath: parsed.CLINMESH_DATABASE_PATH,
    ...(parsed.CLINMESH_SESSION_DATABASE_PATH === undefined ? {} : { sessionDatabasePath: parsed.CLINMESH_SESSION_DATABASE_PATH }),
    guidelineDatabasePath: parsed.CLINMESH_GUIDELINE_DATABASE_PATH ?? defaultGuidelineDatabasePath,
    guidelineNonCommercialUse: parsed.CLINMESH_GUIDELINE_NON_COMMERCIAL_USE,
    guidelineDeploymentPolicy: parsed.CLINMESH_GUIDELINE_DEPLOYMENT_POLICY,
    guidelineLocalEvaluation: parsed.CLINMESH_GUIDELINE_LOCAL_EVALUATION,
    ...(demoPassword === undefined ? {} : { demoPassword }),
    ...(resolvedDemoProfile === undefined ? {} : { demoProfile: resolvedDemoProfile }),
    ...(parsed.CLINMESH_RUNTIME_ASSEMBLY_PATH === undefined ? {} : {
      runtimeAssemblyPath: parsed.CLINMESH_RUNTIME_ASSEMBLY_PATH,
    }),
    ...(parsed.CLINMESH_DRG_RULES_DIRECTORY === undefined ? {} : {
      drgRulesDirectory: parsed.CLINMESH_DRG_RULES_DIRECTORY,
      drgRulesReviewPath: parsed.CLINMESH_DRG_RULES_REVIEW_PATH!,
    }),
    hostname: parsed.CLINMESH_HOST,
    inboundDeadLetterRetentionDays: parsed.CLINMESH_INBOUND_DEAD_LETTER_RETENTION_DAYS,
    imagingAssetDirectory: parsed.CLINMESH_IMAGING_ASSET_DIRECTORY ?? defaultImagingAssetDirectory,
    imagingCatalogDirectory: parsed.CLINMESH_IMAGING_CATALOG_DIRECTORY ?? defaultImagingCatalogDirectory,
    ...(launchConfig === undefined ? {} : { launch: launchConfig }),
    pathologyAssetDirectory: parsed.CLINMESH_PATHOLOGY_ASSET_DIRECTORY ?? defaultPathologyAssetDirectory,
    pathologyCatalogDirectory: parsed.CLINMESH_PATHOLOGY_CATALOG_DIRECTORY ?? defaultPathologyCatalogDirectory,
    ...(medicalSpatialConfig === undefined ? {} : { medicalSpatial: { config: medicalSpatialConfig } }),
    localCliProvidersEnabled: parsed.CLINMESH_LOCAL_CLI_PROVIDERS,
    integrationProbeEndpoints: parseIntegrationProbeEndpointsEnv(parsed.CLINMESH_INTEGRATION_PROBE_ENDPOINTS),
    llmAllowPrivateHosts: parseAllowPrivateHostsEnv(parsed.CLINMESH_LLM_ALLOW_PRIVATE_HOSTS),
    onPremLlmEndpoints: parseOnPremLlmEndpointsEnv(parsed.CLINMESH_ON_PREM_LLM_ENDPOINTS),
    onPremRecognitionEndpoints: parseOnPremRecognitionEndpointsEnv(parsed.CLINMESH_ON_PREM_RECOGNITION_ENDPOINTS),
    onPremSpeechEndpoints: parseOnPremSpeechEndpointsEnv(parsed.CLINMESH_ON_PREM_SPEECH_ENDPOINTS),
    metrics: {
      enabled: parsed.CLINMESH_METRICS_ENABLED,
      hostname: parsed.CLINMESH_METRICS_HOST,
      port: parsed.CLINMESH_METRICS_PORT,
    },
    port: parsed.CLINMESH_PORT,
    ...(parsed.CLINMESH_REFERENCE_DATABASE_PATH === undefined
      ? {}
      : { referenceDatabasePath: parsed.CLINMESH_REFERENCE_DATABASE_PATH }),
    ...(referenceReleaseId === undefined ? {} : { referenceReleaseId }),
    referenceVerifyMode: parsed.CLINMESH_REFERENCE_VERIFY_MODE,
    telemetry: {
      logLevel: parsed.CLINMESH_LOG_LEVEL,
      otlp: {
        enabled: parsed.CLINMESH_OTEL_EXPORTER_OTLP_ENABLED,
        ...(parsed.CLINMESH_OTEL_EXPORTER_OTLP_ENDPOINT === undefined
          ? {}
          : { endpoint: parsed.CLINMESH_OTEL_EXPORTER_OTLP_ENDPOINT }),
        timeoutMs: parsed.CLINMESH_OTEL_EXPORTER_OTLP_TIMEOUT_MS,
      },
      serviceName: parsed.CLINMESH_OTEL_SERVICE_NAME,
    },
    trustedOrigins,
    ...(hasVoiceConfig
      ? {
          voice: {
            sttProvider: parsed.CLINMESH_VOICE_STT_PROVIDER,
            ttsProvider: parsed.CLINMESH_VOICE_TTS_PROVIDER,
            sttEndpointId: parsed.CLINMESH_VOICE_STT_ENDPOINT_ID,
            ttsEndpointId: parsed.CLINMESH_VOICE_TTS_ENDPOINT_ID,
            sttToken: parsed.CLINMESH_VOICE_STT_TOKEN,
            ttsToken: parsed.CLINMESH_VOICE_TTS_TOKEN,
            upstreamTimeoutMs: parsed.CLINMESH_VOICE_UPSTREAM_TIMEOUT_MS,
            finishTimeoutMs: parsed.CLINMESH_VOICE_FINISH_TIMEOUT_MS,
            ...(parsed.CLINMESH_VOICE_FILE_TRIAL === 'true' ? { fileTrial: true } : {}),
            ...(bailianToken ? { bailianToken } : {}),
            ...(bailianWorkspace ? { bailianWorkspace } : {}),
            ...(bailianWsUrl ? { bailianWsUrl } : {}),
            ...(defaultVoice ? { defaultVoice } : {}),
          },
        }
      : {}),
    voiceLimits: {
      sttMaxConcurrentPerUser: parsed.CLINMESH_VOICE_STT_MAX_CONCURRENT_PER_USER,
      sttMaxConcurrentGlobal: parsed.CLINMESH_VOICE_STT_MAX_CONCURRENT_GLOBAL,
      sttIdleTimeoutMs: parsed.CLINMESH_VOICE_STT_IDLE_TIMEOUT_MS,
      sttMaxControlPerMin: parsed.CLINMESH_VOICE_STT_MAX_CONTROL_PER_MIN,
      sttControlBurst: parsed.CLINMESH_VOICE_STT_CONTROL_BURST,
      sttMaxAudioBytesPerSec: parsed.CLINMESH_VOICE_STT_MAX_AUDIO_BYTES_PER_SEC,
      sttAudioBurstBytes: parsed.CLINMESH_VOICE_STT_AUDIO_BURST_BYTES,
      sttMaxAudioFramesPerSec: parsed.CLINMESH_VOICE_STT_MAX_AUDIO_FRAMES_PER_SEC,
      sttAudioBurstFrames: parsed.CLINMESH_VOICE_STT_AUDIO_BURST_FRAMES,
      ttsMaxConcurrentPerUser: parsed.CLINMESH_VOICE_TTS_MAX_CONCURRENT_PER_USER,
      ttsMaxConcurrentGlobal: parsed.CLINMESH_VOICE_TTS_MAX_CONCURRENT_GLOBAL,
      ttsMaxRequestsPerMinPerUser: parsed.CLINMESH_VOICE_TTS_MAX_REQUESTS_PER_MIN_PER_USER,
      ttsMaxRequestsPerMinGlobal: parsed.CLINMESH_VOICE_TTS_MAX_REQUESTS_PER_MIN_GLOBAL,
    },
    previsitTrialEntry: parsed.CLINMESH_PREVISIT_TRIAL_ENTRY === undefined
      ? worldMode === 'sandbox'
      : parsed.CLINMESH_PREVISIT_TRIAL_ENTRY === 'true',
    ...(parsed.CLINMESH_WEB_ROOT === undefined ? {} : { webRoot: parsed.CLINMESH_WEB_ROOT }),
    ...(parsed.CLINMESH_PATIENT_ROOT === undefined ? {} : { patientRoot: parsed.CLINMESH_PATIENT_ROOT }),
  }
}
