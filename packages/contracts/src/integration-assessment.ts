import { z } from 'zod'
import { commandResponseSchema, worldModeSchema } from './his.ts'
import { INBOUND_DATA_FEED_PORT_KEYS } from './narrow-ports.ts'
import {
  CAPABILITY_PORT_KEYS,
  capabilityPortKeySchema,
  capabilityScopeSchema,
  launchSignatureModeSchema,
  type CapabilityAccessLevel,
  type CapabilityPortKey,
  type CapabilityScope,
} from './runtime-assembly.ts'

export {
  CAPABILITY_PORT_KEYS,
  capabilityPortKeySchema,
  capabilityScopeSchema,
  launchSignatureModeSchema,
  type CapabilityPortKey,
  type CapabilityScope,
}

const nonBlankStringSchema = z.string().trim().min(1)
const isoDatetimeSchema = z.iso.datetime({ offset: true })

export const INTEGRATION_ASSESSMENT_SCHEMA_VERSION = 1 as const

export const INTEGRATION_ACCESS_LEVELS = ['L0.5', 'L1', 'L2', 'L3'] as const
export const integrationAccessLevelSchema = z.enum(INTEGRATION_ACCESS_LEVELS)
export type IntegrationAccessLevel = z.infer<typeof integrationAccessLevelSchema>

export const INTEGRATION_ACCESS_LEVEL_TO_CAPABILITY_ACCESS_LEVEL: Readonly<
  Record<IntegrationAccessLevel, Exclude<CapabilityAccessLevel, 'full-internal'>>
> = {
  'L0.5': 'L0.5-upload',
  L1: 'L1-readonly',
  L2: 'L2-context-launch',
  L3: 'L3-controlled-write',
}

export const ID_BACKFILL_CAPABILITIES = ['yes', 'no', 'partial', 'not-applicable'] as const
export const idBackfillCapabilitySchema = z.enum(ID_BACKFILL_CAPABILITIES)
export type IdBackfillCapability = z.infer<typeof idBackfillCapabilitySchema>

export const EXTERNAL_PROTOCOL_KINDS = [
  'fhir-r5',
  'fhir-r4',
  'hl7-v2',
  'soap-webservice',
  'hl7-v3',
  'cda',
  'rest-json',
  'database-view',
  'file-export',
  'other',
] as const
export const externalProtocolKindSchema = z.enum(EXTERNAL_PROTOCOL_KINDS)
export type ExternalProtocolKind = z.infer<typeof externalProtocolKindSchema>

export const PROTOCOL_ADAPTER_PLACEMENTS = [
  'none',
  'hospital-integration-engine',
  'peripheral-adapter',
  'undecided',
] as const
export const protocolAdapterPlacementSchema = z.enum(PROTOCOL_ADAPTER_PLACEMENTS)
export type ProtocolAdapterPlacement = z.infer<typeof protocolAdapterPlacementSchema>

export const LAUNCH_SIGNATURE_ALGORITHMS = ['RS256', 'ES256', 'HS256', 'none'] as const
export const launchSignatureAlgorithmSchema = z.enum(LAUNCH_SIGNATURE_ALGORITHMS)
export type LaunchSignatureAlgorithm = z.infer<typeof launchSignatureAlgorithmSchema>

export const LAUNCH_KEY_DELIVERY_MODES = [
  'jwks-url',
  'static-public-key-file',
  'shared-secret-degraded',
  'none',
] as const
export const launchKeyDeliveryModeSchema = z.enum(LAUNCH_KEY_DELIVERY_MODES)
export type LaunchKeyDeliveryMode = z.infer<typeof launchKeyDeliveryModeSchema>

export const LAUNCH_EMBED_MODES = [
  'new-tab',
  'iframe-https-partitioned',
  'not-applicable',
] as const
export const launchEmbedModeSchema = z.enum(LAUNCH_EMBED_MODES)
export type LaunchEmbedMode = z.infer<typeof launchEmbedModeSchema>

export const INTEGRATION_PILOT_SCOPES = ['P-01', 'P-02', 'P-03', 'custom'] as const
export const integrationPilotScopeSchema = z.enum(INTEGRATION_PILOT_SCOPES)
export type IntegrationPilotScope = z.infer<typeof integrationPilotScopeSchema>

export const INTEGRATION_PROBE_METHODS = ['GET', 'HEAD'] as const
export const integrationProbeMethodSchema = z.enum(INTEGRATION_PROBE_METHODS)
export type IntegrationProbeMethod = z.infer<typeof integrationProbeMethodSchema>

export const INTEGRATION_PROBE_ENDPOINT_SOURCES = ['integration-probe', 'on-prem-llm'] as const
export const integrationProbeEndpointSourceSchema = z.enum(INTEGRATION_PROBE_ENDPOINT_SOURCES)
export type IntegrationProbeEndpointSource = z.infer<typeof integrationProbeEndpointSourceSchema>

export const INTEGRATION_PROBE_EGRESS_POLICIES = [
  'intranet-only',
  'remote-distribution',
  'external-llm',
  'cloud-and-browser-voice',
] as const
export const integrationProbeEgressPolicySchema = z.enum(INTEGRATION_PROBE_EGRESS_POLICIES)
export type IntegrationProbeEgressPolicy = z.infer<typeof integrationProbeEgressPolicySchema>

export const integrationProbeHeadersSummarySchema = z.object({
  contentType: z.string().trim().max(200).nullable(),
  server: z.string().trim().max(200).nullable(),
  date: z.string().trim().max(100).nullable(),
  allow: z.string().trim().max(200).nullable(),
  cacheControl: z.string().trim().max(200).nullable(),
  etagPresent: z.boolean(),
  fhirVersion: z.string().trim().max(64).nullable(),
}).strict()
export type IntegrationProbeHeadersSummary = z.infer<typeof integrationProbeHeadersSummarySchema>

export const integrationProbeResultSchema = z.object({
  probeId: nonBlankStringSchema.max(128),
  probedAt: isoDatetimeSchema,
  probedByActorId: nonBlankStringSchema.max(128),
  probedByActorKind: z.enum(['human', 'agent']),
  endpointId: nonBlankStringSchema.max(128),
  endpointSource: integrationProbeEndpointSourceSchema,
  endpointUrl: z.url().max(1024),
  portKey: capabilityPortKeySchema.optional(),
  method: integrationProbeMethodSchema,
  reachable: z.boolean(),
  statusCode: z.number().int().min(100).max(599).nullable(),
  latencyMs: z.number().int().min(0).max(600_000),
  redirectCount: z.number().int().min(0).max(5),
  headersSummary: integrationProbeHeadersSummarySchema,
  clockSkewObservedSeconds: z.number().min(-86_400).max(86_400).nullable(),
  capabilitiesDetected: z.array(nonBlankStringSchema.max(128)).max(32),
  errorCode: nonBlankStringSchema.max(128).nullable(),
  errorSummary: z.string().trim().max(300).nullable(),
}).strict()
export type IntegrationProbeResult = z.infer<typeof integrationProbeResultSchema>

export const portExpectedLoadSchema = z.object({
  requestsPerMinute: z.number().min(0).max(1_000_000).nullable(),
  dailyVolume: z.number().int().min(0).max(100_000_000).nullable(),
  notesZh: z.string().trim().max(500).optional(),
}).strict()
export type PortExpectedLoad = z.infer<typeof portExpectedLoadSchema>

export const portProtocolAdaptationSchema = z.object({
  required: z.boolean(),
  sourceProtocols: z.array(externalProtocolKindSchema).max(10),
  adapterPlacement: protocolAdapterPlacementSchema,
  notesZh: z.string().trim().max(500).optional(),
}).strict().superRefine((value, context) => {
  if (value.required && value.adapterPlacement === 'none') {
    context.addIssue({
      code: 'custom',
      path: ['adapterPlacement'],
      message: '需要外围协议适配时，adapterPlacement 不能为 none',
    })
  }
})
export type PortProtocolAdaptation = z.infer<typeof portProtocolAdaptationSchema>

export const portIntegrationAssessmentSchema = z.object({
  portKey: capabilityPortKeySchema,
  accessLevel: integrationAccessLevelSchema,
  counterpartySystem: z.string().trim().max(200).optional(),
  supportsIdBackfill: idBackfillCapabilitySchema,
  expectedLatencyMs: z.number().int().min(0).max(86_400_000).nullable(),
  expectedPeakLoad: portExpectedLoadSchema,
  protocolAdaptation: portProtocolAdaptationSchema,
  readOnlyEndpointId: nonBlankStringSchema.max(128).optional(),
  notesZh: z.string().trim().max(1000).optional(),
  lastProbeResult: integrationProbeResultSchema.optional(),
}).strict()
export type PortIntegrationAssessment = z.infer<typeof portIntegrationAssessmentSchema>

export const clockSyncAssessmentSchema = z.object({
  ntpSynced: z.boolean(),
  ntpSource: z.string().trim().max(200).optional(),
  maxClockSkewSeconds: z.number().min(0).max(3600).nullable(),
  meetsLaunchSkewBudget: z.boolean(),
  notesZh: z.string().trim().max(500).optional(),
}).strict().superRefine((value, context) => {
  if (value.meetsLaunchSkewBudget && value.maxClockSkewSeconds !== null && value.maxClockSkewSeconds > 5) {
    context.addIssue({
      code: 'custom',
      path: ['meetsLaunchSkewBudget'],
      message: '诊间拉起时钟容差上限为 5 秒，maxClockSkewSeconds 大于 5 时 meetsLaunchSkewBudget 不能为 true',
    })
  }
})
export type ClockSyncAssessment = z.infer<typeof clockSyncAssessmentSchema>

export const launchSignatureAssessmentSchema = z.object({
  mode: launchSignatureModeSchema,
  algorithm: launchSignatureAlgorithmSchema,
  jwksOrPublicKeyDelivery: launchKeyDeliveryModeSchema,
  supportsKidRotation: z.boolean(),
  embedMode: launchEmbedModeSchema,
  degradedApprovalNoteZh: z.string().trim().max(500).optional(),
}).strict().superRefine((value, context) => {
  if (value.mode === 'asymmetric') {
    if (value.algorithm !== 'RS256' && value.algorithm !== 'ES256') {
      context.addIssue({
        code: 'custom',
        path: ['algorithm'],
        message: '非对称拉起签名仅支持 RS256 或 ES256',
      })
    }
    if (value.jwksOrPublicKeyDelivery !== 'jwks-url' && value.jwksOrPublicKeyDelivery !== 'static-public-key-file') {
      context.addIssue({
        code: 'custom',
        path: ['jwksOrPublicKeyDelivery'],
        message: '非对称拉起签名须采用 jwks-url 或 static-public-key-file 分发公钥',
      })
    }
  } else if (value.mode === 'hmac-degraded') {
    if (value.algorithm !== 'HS256') {
      context.addIssue({
        code: 'custom',
        path: ['algorithm'],
        message: '降级对称签名仅支持 HS256',
      })
    }
    if (value.jwksOrPublicKeyDelivery !== 'shared-secret-degraded') {
      context.addIssue({
        code: 'custom',
        path: ['jwksOrPublicKeyDelivery'],
        message: '降级对称签名须标明 shared-secret-degraded',
      })
    }
  } else if (value.mode === 'disabled') {
    if (value.algorithm !== 'none') {
      context.addIssue({
        code: 'custom',
        path: ['algorithm'],
        message: '未启用诊间拉起时 algorithm 应为 none',
      })
    }
    if (value.jwksOrPublicKeyDelivery !== 'none') {
      context.addIssue({
        code: 'custom',
        path: ['jwksOrPublicKeyDelivery'],
        message: '未启用诊间拉起时 jwksOrPublicKeyDelivery 应为 none',
      })
    }
  }
})
export type LaunchSignatureAssessment = z.infer<typeof launchSignatureAssessmentSchema>

export const protocolAdaptationOverviewSchema = z.object({
  hospitalIntegrationEngineAvailable: z.boolean(),
  engineVendorOrType: z.string().trim().max(200).optional(),
  requiresPeripheralAdapter: z.boolean(),
  notesZh: z.string().trim().max(1000).optional(),
}).strict()
export type ProtocolAdaptationOverview = z.infer<typeof protocolAdaptationOverviewSchema>

export const integrationAssessmentChecklistSchema = z.object({
  schemaVersion: z.literal(INTEGRATION_ASSESSMENT_SCHEMA_VERSION),
  hospitalId: nonBlankStringSchema.max(128),
  hospitalNameZh: nonBlankStringSchema.max(200),
  pilotScope: integrationPilotScopeSchema.default('P-01'),
  capabilityScope: capabilityScopeSchema.default('specialist-lite'),
  targetGoLiveQuarter: nonBlankStringSchema.max(64).optional(),
  summaryNotesZh: z.string().trim().max(2000).optional(),
  clockSync: clockSyncAssessmentSchema,
  launchSignature: launchSignatureAssessmentSchema,
  protocolAdaptationOverview: protocolAdaptationOverviewSchema,
  ports: z.array(portIntegrationAssessmentSchema).length(CAPABILITY_PORT_KEYS.length),
}).strict().superRefine((checklist, context) => {
  const seen = new Set<CapabilityPortKey>()
  for (let index = 0; index < checklist.ports.length; index += 1) {
    const port = checklist.ports[index]!
    if (seen.has(port.portKey)) {
      context.addIssue({
        code: 'custom',
        path: ['ports', index, 'portKey'],
        message: `重复的窄端口评估条目：${port.portKey}`,
      })
    }
    seen.add(port.portKey)
  }
  for (const key of CAPABILITY_PORT_KEYS) {
    if (!seen.has(key)) {
      context.addIssue({
        code: 'custom',
        path: ['ports'],
        message: `缺少必需的窄端口评估条目：${key}`,
      })
    }
  }
})
export type IntegrationAssessmentChecklist = z.infer<typeof integrationAssessmentChecklistSchema>

const INBOUND_FEED_PORT_SET: ReadonlySet<CapabilityPortKey> = new Set(INBOUND_DATA_FEED_PORT_KEYS)

export function createDefaultIntegrationAssessmentChecklist(input: {
  readonly hospitalId?: string | undefined
  readonly hospitalNameZh?: string | undefined
  readonly pilotScope?: IntegrationPilotScope | undefined
  readonly capabilityScope?: CapabilityScope | undefined
} = {}): IntegrationAssessmentChecklist {
  return integrationAssessmentChecklistSchema.parse({
    schemaVersion: INTEGRATION_ASSESSMENT_SCHEMA_VERSION,
    hospitalId: input.hospitalId ?? 'hospital-pending-assessment',
    hospitalNameZh: input.hospitalNameZh ?? '待评估试点医院',
    pilotScope: input.pilotScope ?? 'P-01',
    capabilityScope: input.capabilityScope ?? 'specialist-lite',
    clockSync: {
      ntpSynced: false,
      maxClockSkewSeconds: null,
      meetsLaunchSkewBudget: false,
    },
    launchSignature: {
      mode: 'disabled',
      algorithm: 'none',
      jwksOrPublicKeyDelivery: 'none',
      supportsKidRotation: false,
      embedMode: 'not-applicable',
    },
    protocolAdaptationOverview: {
      hospitalIntegrationEngineAvailable: false,
      requiresPeripheralAdapter: false,
    },
    ports: CAPABILITY_PORT_KEYS.map(portKey => ({
      portKey,
      accessLevel: 'L0.5',
      supportsIdBackfill: INBOUND_FEED_PORT_SET.has(portKey) ? 'no' : 'not-applicable',
      expectedLatencyMs: null,
      expectedPeakLoad: {
        requestsPerMinute: null,
        dailyVolume: null,
      },
      protocolAdaptation: {
        required: false,
        sourceProtocols: [],
        adapterPlacement: 'none',
      },
    })),
  })
}

export const allowedProbeEndpointViewSchema = z.object({
  endpointId: nonBlankStringSchema.max(128),
  source: integrationProbeEndpointSourceSchema,
  baseUrl: z.url().max(1024),
  egressPolicy: integrationProbeEgressPolicySchema,
}).strict()
export type AllowedProbeEndpointView = z.infer<typeof allowedProbeEndpointViewSchema>

export const integrationAssessmentDraftRecordSchema = z.object({
  draftRevision: z.number().int().positive(),
  status: z.literal('draft'),
  checklist: integrationAssessmentChecklistSchema,
  probeResults: z.array(integrationProbeResultSchema).max(50),
  proposedByActorId: nonBlankStringSchema.max(128),
  proposedByActorKind: z.enum(['human', 'agent']),
  sourceKind: z.enum(['manual', 'agent-proposal', 'probe-assisted']),
  proposalNoteZh: z.string().trim().max(1000).optional(),
  updatedAt: isoDatetimeSchema,
}).strict()
export type IntegrationAssessmentDraftRecord = z.infer<typeof integrationAssessmentDraftRecordSchema>

export const integrationAssessmentConfirmedRecordSchema = z.object({
  confirmedVersion: z.number().int().positive(),
  status: z.literal('confirmed'),
  basedOnDraftRevision: z.number().int().positive(),
  checklist: integrationAssessmentChecklistSchema,
  confirmedByActorId: nonBlankStringSchema.max(128),
  confirmationNoteZh: z.string().trim().max(1000).optional(),
  confirmedAt: isoDatetimeSchema,
}).strict()
export type IntegrationAssessmentConfirmedRecord = z.infer<typeof integrationAssessmentConfirmedRecordSchema>

export const integrationAssessmentStateResponseSchema = z.object({
  workspaceId: nonBlankStringSchema.max(128),
  worldMode: worldModeSchema,
  draft: integrationAssessmentDraftRecordSchema.nullable(),
  confirmed: integrationAssessmentConfirmedRecordSchema.nullable(),
  hasUnconfirmedDraftChanges: z.boolean(),
  allowedProbeEndpoints: z.array(allowedProbeEndpointViewSchema),
}).strict()
export type IntegrationAssessmentStateResponse = z.infer<typeof integrationAssessmentStateResponseSchema>

export const portIntegrationAssessmentPatchSchema = z.object({
  portKey: capabilityPortKeySchema,
  accessLevel: integrationAccessLevelSchema.optional(),
  counterpartySystem: z.string().trim().max(200).optional(),
  supportsIdBackfill: idBackfillCapabilitySchema.optional(),
  expectedLatencyMs: z.number().int().min(0).max(86_400_000).nullable().optional(),
  expectedPeakLoad: portExpectedLoadSchema.optional(),
  protocolAdaptation: portProtocolAdaptationSchema.optional(),
  readOnlyEndpointId: nonBlankStringSchema.max(128).optional(),
  notesZh: z.string().trim().max(1000).optional(),
}).strict()
export type PortIntegrationAssessmentPatch = z.infer<typeof portIntegrationAssessmentPatchSchema>

export const proposeIntegrationAssessmentInputSchema = z.object({
  expectedDraftRevision: z.number().int().nonnegative().optional(),
  hospitalId: nonBlankStringSchema.max(128).optional(),
  hospitalNameZh: nonBlankStringSchema.max(200).optional(),
  pilotScope: integrationPilotScopeSchema.optional(),
  capabilityScope: capabilityScopeSchema.optional(),
  targetGoLiveQuarter: nonBlankStringSchema.max(64).optional(),
  summaryNotesZh: z.string().trim().max(2000).optional(),
  clockSync: clockSyncAssessmentSchema.optional(),
  launchSignature: launchSignatureAssessmentSchema.optional(),
  protocolAdaptationOverview: protocolAdaptationOverviewSchema.optional(),
  ports: z.array(portIntegrationAssessmentPatchSchema).min(1).max(CAPABILITY_PORT_KEYS.length).optional(),
  proposalNoteZh: z.string().trim().max(1000).optional(),
}).strict().superRefine((input, context) => {
  const hasContent = input.hospitalId !== undefined
    || input.hospitalNameZh !== undefined
    || input.pilotScope !== undefined
    || input.capabilityScope !== undefined
    || input.targetGoLiveQuarter !== undefined
    || input.summaryNotesZh !== undefined
    || input.clockSync !== undefined
    || input.launchSignature !== undefined
    || input.protocolAdaptationOverview !== undefined
    || input.ports !== undefined
    || input.proposalNoteZh !== undefined
  if (!hasContent) {
    context.addIssue({
      code: 'custom',
      message: '起草或更新接入评估清单草稿时至少需提供一项评估内容',
    })
  }
  if (input.ports !== undefined) {
    const seen = new Set<CapabilityPortKey>()
    for (let index = 0; index < input.ports.length; index += 1) {
      const key = input.ports[index]!.portKey
      if (seen.has(key)) {
        context.addIssue({
          code: 'custom',
          path: ['ports', index, 'portKey'],
          message: `端口补丁包含重复的 portKey：${key}`,
        })
      }
      seen.add(key)
    }
  }
})
export type ProposeIntegrationAssessmentInput = z.infer<typeof proposeIntegrationAssessmentInputSchema>

export const proposeIntegrationAssessmentDataSchema = z.object({
  workspaceId: nonBlankStringSchema.max(128),
  worldMode: worldModeSchema,
  draft: integrationAssessmentDraftRecordSchema,
  confirmed: integrationAssessmentConfirmedRecordSchema.nullable(),
  hasUnconfirmedDraftChanges: z.boolean(),
}).strict()
export type ProposeIntegrationAssessmentData = z.infer<typeof proposeIntegrationAssessmentDataSchema>

export const proposeIntegrationAssessmentResponseSchema = commandResponseSchema(
  proposeIntegrationAssessmentDataSchema,
)
export type ProposeIntegrationAssessmentResponse = z.infer<typeof proposeIntegrationAssessmentResponseSchema>

export const confirmIntegrationAssessmentInputSchema = z.object({
  expectedDraftRevision: z.number().int().positive(),
  confirmationNoteZh: z.string().trim().max(1000).optional(),
}).strict()
export type ConfirmIntegrationAssessmentInput = z.infer<typeof confirmIntegrationAssessmentInputSchema>

export const confirmIntegrationAssessmentDataSchema = z.object({
  workspaceId: nonBlankStringSchema.max(128),
  worldMode: worldModeSchema,
  draft: integrationAssessmentDraftRecordSchema,
  confirmed: integrationAssessmentConfirmedRecordSchema,
  hasUnconfirmedDraftChanges: z.boolean(),
}).strict()
export type ConfirmIntegrationAssessmentData = z.infer<typeof confirmIntegrationAssessmentDataSchema>

export const confirmIntegrationAssessmentResponseSchema = commandResponseSchema(
  confirmIntegrationAssessmentDataSchema,
)
export type ConfirmIntegrationAssessmentResponse = z.infer<typeof confirmIntegrationAssessmentResponseSchema>

export const SENSITIVE_QUERY_KEY_PATTERN = /(?:^|[_.-])(token|secret|password|passwd|pwd|api[_-]?key|access[_-]?key|auth|authorization|cookie|session|credential|signature|sig)(?:$|[_.-])/i
export const READ_ONLY_QUERY_KEY_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/
export const MAX_READ_ONLY_QUERY_PARAMS = 16
export const MAX_READ_ONLY_QUERY_VALUE_LENGTH = 256

function isSafeReadOnlySubpath(rawPath: string): boolean {
  if (rawPath.length === 0) return true
  if (
    rawPath.includes('\0')
    || rawPath.includes('\\')
    || rawPath.includes('://')
    || rawPath.includes('@')
    || rawPath.includes('?')
    || rawPath.includes('#')
    || rawPath.startsWith('//')
  ) {
    return false
  }
  const segments = rawPath.split('/')
  return !segments.some(segment => segment === '..' || segment === '.')
}

export const probeIntegrationEndpointInputSchema = z.object({
  endpoint: nonBlankStringSchema.max(512),
  readOnlyPath: z.string().trim().max(256).optional(),
  readOnlyQuery: z.record(
    z.string().trim().regex(READ_ONLY_QUERY_KEY_PATTERN, '只读查询参数名仅允许字母、数字与 _ . -'),
    z.string().max(MAX_READ_ONLY_QUERY_VALUE_LENGTH),
  ).optional(),
  method: integrationProbeMethodSchema.default('GET'),
  portKey: capabilityPortKeySchema.optional(),
  timeoutMs: z.number().int().min(100).max(15_000).default(5_000),
  expectedDraftRevision: z.number().int().nonnegative().optional(),
}).strict().superRefine((input, context) => {
  if (input.readOnlyPath !== undefined && !isSafeReadOnlySubpath(input.readOnlyPath)) {
    context.addIssue({
      code: 'custom',
      path: ['readOnlyPath'],
      message: 'readOnlyPath 必须为不含路径穿越、协议或查询串的相对只读子路径',
    })
  }
  if (input.readOnlyQuery !== undefined) {
    const keys = Object.keys(input.readOnlyQuery)
    if (keys.length > MAX_READ_ONLY_QUERY_PARAMS) {
      context.addIssue({
        code: 'custom',
        path: ['readOnlyQuery'],
        message: `readOnlyQuery 最多包含 ${MAX_READ_ONLY_QUERY_PARAMS} 个查询参数`,
      })
    }
    for (const key of keys) {
      if (SENSITIVE_QUERY_KEY_PATTERN.test(key)) {
        context.addIssue({
          code: 'custom',
          path: ['readOnlyQuery', key],
          message: `readOnlyQuery 禁止携带敏感参数名：${key}`,
        })
      }
    }
  }
})
export type ProbeIntegrationEndpointInput = z.infer<typeof probeIntegrationEndpointInputSchema>

export const probeIntegrationEndpointDataSchema = z.object({
  workspaceId: nonBlankStringSchema.max(128),
  worldMode: worldModeSchema,
  probe: integrationProbeResultSchema,
  draft: integrationAssessmentDraftRecordSchema,
  confirmed: integrationAssessmentConfirmedRecordSchema.nullable(),
  hasUnconfirmedDraftChanges: z.boolean(),
}).strict()
export type ProbeIntegrationEndpointData = z.infer<typeof probeIntegrationEndpointDataSchema>

export const probeIntegrationEndpointResponseSchema = commandResponseSchema(
  probeIntegrationEndpointDataSchema,
)
export type ProbeIntegrationEndpointResponse = z.infer<typeof probeIntegrationEndpointResponseSchema>
