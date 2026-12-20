import {
  CAPABILITY_PORT_KEYS,
  chargeCaptureSubmitInputSchema,
  criticalAlertCurrentStatusResultSchema,
  criticalAlertStatusPollResultSchema,
  criticalAlertStatusQueryInputSchema,
  diagnosticReportAuthoritativeFetchResultSchema,
  diagnosticReportFeedPullResultSchema,
  externalClinicalWriteCapabilitiesSchema,
  externalClinicalWriteStatusPollResultSchema,
  externalClinicalWriteSubmitInputSchema,
  externalEvidenceQueryInputSchema,
  externalEvidenceQueryResultSchema,
  inboundAuthoritativeFetchInputSchema,
  inboundCallbackSignatureInputSchema,
  inboundCallbackVerificationResultSchema,
  inboundFeedHandshakeInputSchema,
  inboundFeedHandshakeResultSchema,
  inboundFeedPullInputSchema,
  inboundStatusHandshakeInputSchema,
  inboundStatusHandshakeResultSchema,
  medicationListQueryInputSchema,
  medicationListQueryResultSchema,
  outboundNotificationDispatchResultSchema,
  outboundWriteReceiptLookupInputSchema,
  outboundWriteReceiptLookupResultSchema,
  outboundWriteSubmitResultSchema,
  patientChannelCallbackParseInputSchema,
  patientChannelCallbackParseResultSchema,
  patientChannelNotificationInputSchema,
  patientChannelOutboundCallInputSchema,
  patientEncounterAuthoritativeFetchResultSchema,
  patientEncounterFeedPullResultSchema,
  paymentGatePolicyQueryInputSchema,
  paymentGatePolicyQueryResultSchema,
  serviceRequestAuthoritativeFetchResultSchema,
  serviceRequestFeedPullResultSchema,
  staffIdentityQueryInputSchema,
  staffIdentityQueryResultSchema,
  type CapabilityPortKey,
  type CapabilityPortTypeMap,
  type ChargeCapturePort,
  type ChargeCaptureSubmitInput,
  type CriticalAlertCurrentStatusResult,
  type CriticalAlertStatusPollResult,
  type CriticalAlertStatusPort,
  type CriticalAlertStatusQueryInput,
  type DiagnosticReportFeedPayload,
  type DiagnosticReportFeedPort,
  type ExternalClinicalWriteCapabilities,
  type ExternalClinicalWritePort,
  type ExternalClinicalWriteStatusPollResult,
  type ExternalClinicalWriteSubmitInput,
  type ExternalEvidenceQueryInputContract,
  type ExternalEvidenceQueryResultStrict,
  type ExternalEvidenceSourcePort,
  type InboundAuthoritativeFetchInput,
  type InboundAuthoritativeFetchResult,
  type InboundCallbackSignatureInput,
  type InboundCallbackVerificationResult,
  type InboundDataFeedPort,
  type InboundDataFeedPortKey,
  type InboundFeedEnvelope,
  type InboundFeedHandshakeInput,
  type InboundFeedHandshakeResult,
  type InboundFeedPullInput,
  type InboundFeedPullResult,
  type InboundStatusHandshakeInput,
  type InboundStatusHandshakeResult,
  type MedicationListPort,
  type MedicationListQueryInput,
  type MedicationListQueryResult,
  type OutboundNotificationDispatchResult,
  type OutboundWriteReceiptLookupInput,
  type OutboundWriteReceiptLookupResult,
  type OutboundWriteSubmitResult,
  type PatientChannelCallbackParseInput,
  type PatientChannelCallbackParseResult,
  type PatientChannelNotificationInput,
  type PatientChannelOutboundCallInput,
  type PatientChannelPort,
  type PatientEncounterFeedPayload,
  type PatientEncounterFeedPort,
  type PaymentGatePolicyPort,
  type PaymentGatePolicyQueryInput,
  type PaymentGatePolicyQueryResult,
  type ServiceRequestFeedPayload,
  type ServiceRequestFeedPort,
  type StaffIdentityPort,
  type StaffIdentityQueryInput,
  type StaffIdentityQueryResult,
} from '@clinmesh/contracts/narrow-ports'
import type { CapabilityAccessLevel, CapabilityBindings } from './runtime-assembly.ts'
import {
  withNarrowPortTelemetry,
  withNarrowPortTelemetryAsync,
  type ClinMeshTelemetry,
} from './telemetry.ts'
import { createPortToken, type PortRegistry, type PortToken } from './unit-of-work.ts'

export interface ExternalAdapterBinding<T = unknown> {
  readonly token: PortToken<T>
  readonly implementation: T
  readonly providerModuleId?: string | undefined
}

// ── Single Kernel-Level Registry of the 11 Capability Port Tokens ────────────

export const STAFF_IDENTITY_PORT = createPortToken<StaffIdentityPort>('staff-identity', {
  owner: 'kernel',
  description: 'Synchronous query narrow port mapping external staff IDs / SSO / CA assertions to ClinMesh practitioners and roles',
})

export const PATIENT_ENCOUNTER_FEED_PORT = createPortToken<PatientEncounterFeedPort>(
  'patient-encounter-feed',
  {
    owner: 'kernel',
    description: 'Inbound data-feed narrow port for EMPI patient identity, outpatient/inpatient encounter lifecycle, and discharge summary snapshots',
  },
)

export const SERVICE_REQUEST_FEED_PORT = createPortToken<ServiceRequestFeedPort>(
  'service-request-feed',
  {
    owner: 'kernel',
    description: 'Inbound data-feed narrow port for hospital diagnostic/laboratory/examination service requests',
  },
)

export const DIAGNOSTIC_REPORT_FEED_PORT = createPortToken<DiagnosticReportFeedPort>(
  'diagnostic-report-feed',
  {
    owner: 'kernel',
    description: 'Inbound data-feed narrow port for laboratory/imaging/examination/pathology reports and post-final amendment/correction/appendix/retraction chains',
  },
)

export const CRITICAL_ALERT_STATUS_PORT = createPortToken<CriticalAlertStatusPort>(
  'critical-alert-status',
  {
    owner: 'kernel',
    description: 'Inbound status-stream narrow port projecting hospital critical alert statuses read-only with monotonic state sequence and heartbeat health',
  },
)

export const MEDICATION_LIST_PORT = createPortToken<MedicationListPort>('medication-list', {
  owner: 'kernel',
  description: 'Synchronous query narrow port returning active patient medications in strict three-state form (ready / unconnected / unknown)',
})

export const PAYMENT_GATE_POLICY_PORT = createPortToken<PaymentGatePolicyPort>(
  'payment-gate-policy',
  {
    owner: 'kernel',
    description: 'Synchronous query narrow port returning payment gate policy (required / external / waived) and fail-closed release status',
  },
)

export const CHARGE_CAPTURE_PORT = createPortToken<ChargeCapturePort>('charge-capture', {
  owner: 'kernel',
  description: 'Outbound write narrow port for hospital billing charge capture (disabled / sends nothing by default) with deterministic idempotency key and receipt lookup',
})

export const EXTERNAL_CLINICAL_WRITE_PORT = createPortToken<ExternalClinicalWritePort>(
  'external-clinical-write',
  {
    owner: 'kernel',
    description: 'Outbound write narrow port for clinician-approved external clinical write commands with capability declaration, four-state submit, downstream receipt status, and monotonic status-stream push',
  },
)

export const EXTERNAL_EVIDENCE_SOURCE_PORT = createPortToken<ExternalEvidenceSourcePort>(
  'external-evidence-source',
  {
    owner: 'kernel',
    description: 'Synchronous query narrow port for external mutual-recognition evidence records and locally uploaded/ingested evidence batches',
  },
)

export const PATIENT_CHANNEL_PORT = createPortToken<PatientChannelPort>('patient-channel', {
  owner: 'kernel',
  description: 'Bidirectional outbound-notification narrow port for patient notification delivery, outbound calls, and inbound callback signature verification',
})

export type CapabilityPortTokenRegistry = {
  readonly [K in CapabilityPortKey]: PortToken<CapabilityPortTypeMap[K]>
}

/**
 * Single canonical kernel-level registry of all 11 capability port tokens keyed
 * 1:1 by `CAPABILITY_PORT_KEYS`. Consumers resolve ports from this registry,
 * implementing modules register `internal` providers only for capabilities they
 * own, slice-injected external adapters take precedence, and `ModuleHost` fills
 * any remaining unbound capability port with its contract-level `unconnected`
 * provider after `link()`.
 */
export const CAPABILITY_PORT_TOKENS: CapabilityPortTokenRegistry = Object.freeze({
  'staff-identity': STAFF_IDENTITY_PORT,
  'patient-encounter-feed': PATIENT_ENCOUNTER_FEED_PORT,
  'service-request-feed': SERVICE_REQUEST_FEED_PORT,
  'diagnostic-report-feed': DIAGNOSTIC_REPORT_FEED_PORT,
  'critical-alert-status': CRITICAL_ALERT_STATUS_PORT,
  'medication-list': MEDICATION_LIST_PORT,
  'payment-gate-policy': PAYMENT_GATE_POLICY_PORT,
  'charge-capture': CHARGE_CAPTURE_PORT,
  'external-clinical-write': EXTERNAL_CLINICAL_WRITE_PORT,
  'external-evidence-source': EXTERNAL_EVIDENCE_SOURCE_PORT,
  'patient-channel': PATIENT_CHANNEL_PORT,
})

export function getCapabilityPortToken<K extends CapabilityPortKey>(
  portKey: K,
): PortToken<CapabilityPortTypeMap[K]> {
  return CAPABILITY_PORT_TOKENS[portKey]
}

// ── Contract-Level Generic `unconnected` Providers ───────────────────────────

export function createUnconnectedStaffIdentityProvider(
  reason = '未接入医院职工身份或单点登录目录提供方',
): StaffIdentityPort {
  return {
    portKey: 'staff-identity',
    provider: 'unconnected',
    async resolveStaffIdentity(rawInput: StaffIdentityQueryInput): Promise<StaffIdentityQueryResult> {
      staffIdentityQueryInputSchema.parse(rawInput)
      return staffIdentityQueryResultSchema.parse({
        status: 'unconnected',
        provider: 'unconnected',
        reason,
      })
    },
  }
}

function createUnconnectedInboundDataFeedProvider<
  TPortKey extends InboundDataFeedPortKey,
  TPayload,
>(options: {
  readonly portKey: TPortKey
  readonly reason: string
  readonly parsePullResult: (
    value: unknown,
  ) => InboundFeedPullResult<InboundFeedEnvelope<TPortKey, TPayload>>
  readonly parseFetchResult: (
    value: unknown,
  ) => InboundAuthoritativeFetchResult<TPayload>
}): InboundDataFeedPort<TPortKey, TPayload> {
  const { portKey, reason, parsePullResult, parseFetchResult } = options
  return {
    portKey,
    provider: 'unconnected',
    async handshake(rawInput: InboundFeedHandshakeInput): Promise<InboundFeedHandshakeResult> {
      inboundFeedHandshakeInputSchema.parse(rawInput)
      return inboundFeedHandshakeResultSchema.parse({
        status: 'unconnected',
        provider: 'unconnected',
        reason,
      })
    },
    async pullEvents(
      rawInput: InboundFeedPullInput,
    ): Promise<InboundFeedPullResult<InboundFeedEnvelope<TPortKey, TPayload>>> {
      inboundFeedPullInputSchema.parse(rawInput)
      return parsePullResult({
        status: 'unconnected',
        provider: 'unconnected',
        reason,
      })
    },
    async fetchById(
      rawInput: InboundAuthoritativeFetchInput,
    ): Promise<InboundAuthoritativeFetchResult<TPayload>> {
      inboundAuthoritativeFetchInputSchema.parse(rawInput)
      return parseFetchResult({
        status: 'unconnected',
        provider: 'unconnected',
        reason,
      })
    },
  }
}

export function createUnconnectedPatientEncounterFeedProvider(
  reason = '未接入医院患者主索引与就诊入站数据流',
): PatientEncounterFeedPort {
  return createUnconnectedInboundDataFeedProvider<'patient-encounter-feed', PatientEncounterFeedPayload>({
    portKey: 'patient-encounter-feed',
    reason,
    parsePullResult: value => patientEncounterFeedPullResultSchema.parse(value),
    parseFetchResult: value => patientEncounterAuthoritativeFetchResultSchema.parse(value),
  })
}

export function createUnconnectedServiceRequestFeedProvider(
  reason = '未接入医院检查检验申请单入站数据流',
): ServiceRequestFeedPort {
  return createUnconnectedInboundDataFeedProvider<'service-request-feed', ServiceRequestFeedPayload>({
    portKey: 'service-request-feed',
    reason,
    parsePullResult: value => serviceRequestFeedPullResultSchema.parse(value),
    parseFetchResult: value => serviceRequestAuthoritativeFetchResultSchema.parse(value),
  })
}

export function createUnconnectedDiagnosticReportFeedProvider(
  reason = '未接入医院检验检查病理报告入站数据流',
): DiagnosticReportFeedPort {
  return createUnconnectedInboundDataFeedProvider<'diagnostic-report-feed', DiagnosticReportFeedPayload>({
    portKey: 'diagnostic-report-feed',
    reason,
    parsePullResult: value => diagnosticReportFeedPullResultSchema.parse(value),
    parseFetchResult: value => diagnosticReportAuthoritativeFetchResultSchema.parse(value),
  })
}

export function createUnconnectedCriticalAlertStatusProvider(
  reason = '未接入医院危急值状态流提供方',
): CriticalAlertStatusPort {
  return {
    portKey: 'critical-alert-status',
    provider: 'unconnected',
    async handshake(rawInput: InboundFeedHandshakeInput): Promise<InboundFeedHandshakeResult> {
      inboundFeedHandshakeInputSchema.parse(rawInput)
      return inboundFeedHandshakeResultSchema.parse({
        status: 'unconnected',
        provider: 'unconnected',
        reason,
      })
    },
    async pollStatusUpdates(rawInput: InboundFeedPullInput): Promise<CriticalAlertStatusPollResult> {
      inboundFeedPullInputSchema.parse(rawInput)
      return criticalAlertStatusPollResultSchema.parse({
        status: 'unconnected',
        provider: 'unconnected',
        reason,
      })
    },
    async queryCurrentStatus(
      rawInput: CriticalAlertStatusQueryInput,
    ): Promise<CriticalAlertCurrentStatusResult> {
      criticalAlertStatusQueryInputSchema.parse(rawInput)
      return criticalAlertCurrentStatusResultSchema.parse({
        status: 'unconnected',
        provider: 'unconnected',
        reason,
      })
    },
  }
}

export function createUnconnectedMedicationListProvider(
  reason = '未接入药房或在用药清单提供方（不可将未接入视作无在用药）',
): MedicationListPort {
  return {
    portKey: 'medication-list',
    provider: 'unconnected',
    async queryActiveMedications(rawInput: MedicationListQueryInput): Promise<MedicationListQueryResult> {
      medicationListQueryInputSchema.parse(rawInput)
      return medicationListQueryResultSchema.parse({
        status: 'unconnected',
        provider: 'unconnected',
        reason,
      })
    },
  }
}

export function createUnconnectedPaymentGatePolicyProvider(
  reason = '未接入收费门禁策略提供方（fail-closed，不可视作免收）',
): PaymentGatePolicyPort {
  return {
    portKey: 'payment-gate-policy',
    provider: 'unconnected',
    async evaluatePaymentGate(
      rawInput: PaymentGatePolicyQueryInput,
    ): Promise<PaymentGatePolicyQueryResult> {
      paymentGatePolicyQueryInputSchema.parse(rawInput)
      return paymentGatePolicyQueryResultSchema.parse({
        status: 'unconnected',
        provider: 'unconnected',
        reason,
      })
    },
  }
}

export function createUnconnectedChargeCaptureProvider(
  reason = '未接入医院外部计费接口，charge-capture 不发送任何计费事件',
): ChargeCapturePort {
  return {
    portKey: 'charge-capture',
    provider: 'unconnected',
    isEmissionEnabled(): boolean {
      return false
    },
    async submitCharge(rawInput: ChargeCaptureSubmitInput): Promise<OutboundWriteSubmitResult> {
      const input = chargeCaptureSubmitInputSchema.parse(rawInput)
      return outboundWriteSubmitResultSchema.parse({
        status: 'unsupported',
        provider: 'unconnected',
        idempotencyKey: input.idempotencyKey,
        reason,
        reconciliationState: 'none',
      })
    },
    async lookupReceipt(
      rawInput: OutboundWriteReceiptLookupInput,
    ): Promise<OutboundWriteReceiptLookupResult> {
      const input = outboundWriteReceiptLookupInputSchema.parse(rawInput)
      return outboundWriteReceiptLookupResultSchema.parse({
        status: 'unconnected',
        provider: 'unconnected',
        idempotencyKey: input.idempotencyKey,
        reason,
      })
    },
  }
}

export function createUnconnectedExternalClinicalWriteProvider(
  reason = '未接入外部临床写入通道（只读模式，不执行外部回写）',
): ExternalClinicalWritePort {
  return {
    portKey: 'external-clinical-write',
    provider: 'unconnected',
    async getCapabilities(): Promise<ExternalClinicalWriteCapabilities> {
      return externalClinicalWriteCapabilitiesSchema.parse({
        provider: 'unconnected',
        supportedWriteKinds: [],
        supportsExpectedVersion: false,
        supportsRevision: false,
        supportsReceiptLookup: false,
        supportsStatusPush: false,
        maxBatchSize: 0,
        readOnly: true,
      })
    },
    async submitCommand(
      rawInput: ExternalClinicalWriteSubmitInput,
    ): Promise<OutboundWriteSubmitResult> {
      const input = externalClinicalWriteSubmitInputSchema.parse(rawInput)
      return outboundWriteSubmitResultSchema.parse({
        status: 'unsupported',
        provider: 'unconnected',
        idempotencyKey: input.idempotencyKey,
        reason,
        reconciliationState: 'none',
      })
    },
    async lookupReceipt(
      rawInput: OutboundWriteReceiptLookupInput,
    ): Promise<OutboundWriteReceiptLookupResult> {
      const input = outboundWriteReceiptLookupInputSchema.parse(rawInput)
      return outboundWriteReceiptLookupResultSchema.parse({
        status: 'unconnected',
        provider: 'unconnected',
        idempotencyKey: input.idempotencyKey,
        reason,
      })
    },
    async handshake(rawInput: InboundStatusHandshakeInput): Promise<InboundStatusHandshakeResult> {
      inboundStatusHandshakeInputSchema.parse(rawInput)
      return inboundStatusHandshakeResultSchema.parse({
        status: 'unconnected',
        provider: 'unconnected',
        reason,
      })
    },
    async pollStatusUpdates(
      rawInput: InboundFeedPullInput,
    ): Promise<ExternalClinicalWriteStatusPollResult> {
      inboundFeedPullInputSchema.parse(rawInput)
      return externalClinicalWriteStatusPollResultSchema.parse({
        status: 'unconnected',
        provider: 'unconnected',
        reason,
      })
    },
  }
}

export function createUnconnectedExternalEvidenceSourceProvider(
  reason = '未接入院外互认档案或本地资料解析提供方',
): ExternalEvidenceSourcePort {
  return {
    portKey: 'external-evidence-source',
    provider: 'unconnected',
    queryPatientEvidence(rawInput: ExternalEvidenceQueryInputContract): ExternalEvidenceQueryResultStrict {
      externalEvidenceQueryInputSchema.parse(rawInput)
      return externalEvidenceQueryResultSchema.parse({
        status: 'unconnected',
        provider: 'unconnected',
        reason,
      })
    },
  }
}

export function createUnconnectedPatientChannelProvider(
  reason = '未接入患者通道提供方',
): PatientChannelPort {
  return {
    portKey: 'patient-channel',
    provider: 'unconnected',
    async sendNotification(
      rawInput: PatientChannelNotificationInput,
    ): Promise<OutboundNotificationDispatchResult> {
      const input = patientChannelNotificationInputSchema.parse(rawInput)
      return outboundNotificationDispatchResultSchema.parse({
        status: 'unconnected',
        provider: 'unconnected',
        notificationId: input.notificationId,
        idempotencyKey: input.idempotencyKey,
        reason,
      })
    },
    async initiateOutboundCall(
      rawInput: PatientChannelOutboundCallInput,
    ): Promise<OutboundNotificationDispatchResult> {
      const input = patientChannelOutboundCallInputSchema.parse(rawInput)
      return outboundNotificationDispatchResultSchema.parse({
        status: 'unconnected',
        provider: 'unconnected',
        notificationId: input.callId,
        idempotencyKey: input.idempotencyKey,
        reason,
      })
    },
    async verifyInboundCallbackSignature(
      rawInput: InboundCallbackSignatureInput,
    ): Promise<InboundCallbackVerificationResult> {
      inboundCallbackSignatureInputSchema.parse(rawInput)
      return inboundCallbackVerificationResultSchema.parse({
        valid: false,
        provider: 'unconnected',
        reasonCode: 'unconnected',
        reason,
      })
    },
    parseVerifiedCallback(
      rawInput: PatientChannelCallbackParseInput,
    ): PatientChannelCallbackParseResult {
      patientChannelCallbackParseInputSchema.parse(rawInput)
      return patientChannelCallbackParseResultSchema.parse({
        status: 'rejected',
        failureKind: 'signature-invalid',
        reason,
      })
    },
  }
}

export function createUnconnectedCapabilityPortProvider<K extends CapabilityPortKey>(
  portKey: K,
  reason?: string,
): CapabilityPortTypeMap[K] {
  switch (portKey) {
    case 'staff-identity':
      return createUnconnectedStaffIdentityProvider(reason) as CapabilityPortTypeMap[K]
    case 'patient-encounter-feed':
      return createUnconnectedPatientEncounterFeedProvider(reason) as CapabilityPortTypeMap[K]
    case 'service-request-feed':
      return createUnconnectedServiceRequestFeedProvider(reason) as CapabilityPortTypeMap[K]
    case 'diagnostic-report-feed':
      return createUnconnectedDiagnosticReportFeedProvider(reason) as CapabilityPortTypeMap[K]
    case 'critical-alert-status':
      return createUnconnectedCriticalAlertStatusProvider(reason) as CapabilityPortTypeMap[K]
    case 'medication-list':
      return createUnconnectedMedicationListProvider(reason) as CapabilityPortTypeMap[K]
    case 'payment-gate-policy':
      return createUnconnectedPaymentGatePolicyProvider(reason) as CapabilityPortTypeMap[K]
    case 'charge-capture':
      return createUnconnectedChargeCaptureProvider(reason) as CapabilityPortTypeMap[K]
    case 'external-clinical-write':
      return createUnconnectedExternalClinicalWriteProvider(reason) as CapabilityPortTypeMap[K]
    case 'external-evidence-source':
      return createUnconnectedExternalEvidenceSourceProvider(reason) as CapabilityPortTypeMap[K]
    case 'patient-channel':
      return createUnconnectedPatientChannelProvider(reason) as CapabilityPortTypeMap[K]
  }
}

/**
 * Returns `true` when an implementing module should register its built-in
 * `internal` provider for `portKey` during `link()`:
 * - no slice-injected external adapter (or prior provider) is already registered, AND
 * - `capabilityBindings[portKey]` does not explicitly disable internal registration
 *   (`unconnected` or `external-adapter`).
 */
export function shouldRegisterInternalCapabilityPort(input: {
  readonly ports: PortRegistry
  readonly capabilityBindings?: CapabilityBindings | undefined
  readonly portKey: CapabilityPortKey
}): boolean {
  const token = CAPABILITY_PORT_TOKENS[input.portKey]
  if (input.ports.has(token)) return false
  const provider = input.capabilityBindings?.[input.portKey]?.provider
  if (provider === 'unconnected' || provider === 'external-adapter') return false
  return true
}

/**
 * Post-link kernel step executed by `ModuleHost` right after all enabled modules
 * finish `link()` and before `start()`: registers the generic contract-level
 * `unconnected` provider for every capability port in `CAPABILITY_PORT_KEYS`
 * that still has no registered provider.
 */
export function registerUnconnectedCapabilityPortDefaults(
  ports: PortRegistry,
  capabilityBindings?: CapabilityBindings,
): void {
  for (const portKey of CAPABILITY_PORT_KEYS) {
    const token = CAPABILITY_PORT_TOKENS[portKey]
    if (ports.has(token)) continue
    const binding = capabilityBindings?.[portKey]
    const reason =
      binding?.provider === 'unconnected'
        ? `端口已配置为未接入（${binding.sourceLabelZh}）`
        : binding?.provider === 'external-adapter'
          ? `端口已配置为外部适配器（${binding.sourceLabelZh}），但运行时未注入对应适配器实例`
          : undefined
    ports.register(
      token as PortToken<unknown>,
      createUnconnectedCapabilityPortProvider(portKey, reason),
      { providerModuleId: 'kernel' },
    )
  }
}

// ── Unified OpenTelemetry Instrumentation for All 11 Narrow Capability Ports ─

export interface InstrumentCapabilityPortOptions {
  readonly accessLevel?: CapabilityAccessLevel | undefined
}

const instrumentedCapabilityPortTargets = new WeakMap<object, object>()
const CAPABILITY_PORT_KEY_SET: ReadonlySet<string> = new Set<string>(CAPABILITY_PORT_KEYS)

function isCapabilityPortKey(value: string): value is CapabilityPortKey {
  return CAPABILITY_PORT_KEY_SET.has(value)
}

function markInstrumented<T extends object>(wrapped: T, original: object): T {
  instrumentedCapabilityPortTargets.set(wrapped, original)
  return wrapped
}

/**
 * 判断窄能力端口实例是否已被内核遥测层包裹。
 */
export function isCapabilityPortInstrumented(port: object): boolean {
  return instrumentedCapabilityPortTargets.has(port)
}

/**
 * 解包被内核遥测层包裹的窄能力端口，返回底层原始实现引用；
 * 若传入实例未被包裹则原样返回。
 */
export function getUnderlyingCapabilityPort<T extends object>(port: T): T {
  return (instrumentedCapabilityPortTargets.get(port) as T | undefined) ?? port
}

function instrumentInboundDataFeedPort<
  TPortKey extends InboundDataFeedPortKey,
  TPayload,
>(
  port: InboundDataFeedPort<TPortKey, TPayload>,
  telemetry: ClinMeshTelemetry,
  accessLevel?: CapabilityAccessLevel,
): InboundDataFeedPort<TPortKey, TPayload> {
  const baseMeta = {
    portKey: port.portKey,
    provider: port.provider,
    ...(accessLevel === undefined ? {} : { accessLevel }),
  }
  return markInstrumented<InboundDataFeedPort<TPortKey, TPayload>>({
    portKey: port.portKey,
    provider: port.provider,
    handshake(input) {
      return withNarrowPortTelemetryAsync(
        telemetry,
        { ...baseMeta, operation: 'handshake' },
        async (recordMeta) => {
          const result = await port.handshake(input)
          recordMeta({ status: result.status })
          return result
        },
      )
    },
    pullEvents(input) {
      return withNarrowPortTelemetryAsync(
        telemetry,
        { ...baseMeta, operation: 'pullEvents' },
        async (recordMeta) => {
          const result = await port.pullEvents(input)
          recordMeta({
            status: result.status,
            ...(result.status === 'ready' ? { resultCount: result.events.length } : {}),
          })
          return result
        },
      )
    },
    fetchById(input) {
      return withNarrowPortTelemetryAsync(
        telemetry,
        { ...baseMeta, operation: 'fetchById' },
        async (recordMeta) => {
          const result = await port.fetchById(input)
          recordMeta({
            status: result.status,
            ...(result.status === 'found'
              ? { resultCount: 1 }
              : result.status === 'not-found'
                ? { resultCount: 0 }
                : {}),
          })
          return result
        },
      )
    },
  }, port)
}

/**
 * 为 11 个标准窄能力端口（内置提供方、参考外部适配器与未接入占位）统一包裹
 * OpenTelemetry 白名单埋点；仅记录端口键、提供方、可靠性类别、操作名、状态与计数，
 * 绝不记录患者病历、凭据或报文正文。对已包裹实例幂等透传，避免重复 span。
 */
export function instrumentCapabilityPort<K extends CapabilityPortKey>(
  portKey: K,
  port: CapabilityPortTypeMap[K],
  telemetry: ClinMeshTelemetry | undefined,
  options: InstrumentCapabilityPortOptions = {},
): CapabilityPortTypeMap[K] {
  if (telemetry === undefined || instrumentedCapabilityPortTargets.has(port)) {
    return port
  }
  const accessLevel = options.accessLevel
  const accessMeta = accessLevel === undefined ? {} : { accessLevel }

  switch (portKey) {
    case 'staff-identity': {
      const target = port as StaffIdentityPort
      const wrapped: StaffIdentityPort = markInstrumented({
        portKey: target.portKey,
        provider: target.provider,
        resolveStaffIdentity(input) {
          return withNarrowPortTelemetryAsync(
            telemetry,
            { portKey: target.portKey, provider: target.provider, operation: 'resolveStaffIdentity', ...accessMeta },
            async (recordMeta) => {
              const result = await target.resolveStaffIdentity(input)
              recordMeta({
                status: result.status,
                ...(result.status === 'ready' ? { resultCount: result.data.matched ? 1 : 0 } : {}),
              })
              return result
            },
          )
        },
      }, target)
      return wrapped as CapabilityPortTypeMap[K]
    }
    case 'patient-encounter-feed':
      return instrumentInboundDataFeedPort(
        port as PatientEncounterFeedPort,
        telemetry,
        accessLevel,
      ) as CapabilityPortTypeMap[K]
    case 'service-request-feed':
      return instrumentInboundDataFeedPort(
        port as ServiceRequestFeedPort,
        telemetry,
        accessLevel,
      ) as CapabilityPortTypeMap[K]
    case 'diagnostic-report-feed':
      return instrumentInboundDataFeedPort(
        port as DiagnosticReportFeedPort,
        telemetry,
        accessLevel,
      ) as CapabilityPortTypeMap[K]
    case 'critical-alert-status': {
      const target = port as CriticalAlertStatusPort
      const wrapped: CriticalAlertStatusPort = markInstrumented({
        portKey: target.portKey,
        provider: target.provider,
        handshake(input) {
          return withNarrowPortTelemetryAsync(
            telemetry,
            { portKey: target.portKey, provider: target.provider, operation: 'handshake', ...accessMeta },
            async (recordMeta) => {
              const result = await target.handshake(input)
              recordMeta({ status: result.status })
              return result
            },
          )
        },
        pollStatusUpdates(input) {
          return withNarrowPortTelemetryAsync(
            telemetry,
            { portKey: target.portKey, provider: target.provider, operation: 'pollStatusUpdates', ...accessMeta },
            async (recordMeta) => {
              const result = await target.pollStatusUpdates(input)
              recordMeta({
                status: result.status,
                ...(result.status === 'ready' ? { resultCount: result.events.length } : {}),
              })
              return result
            },
          )
        },
        queryCurrentStatus(input) {
          return withNarrowPortTelemetryAsync(
            telemetry,
            { portKey: target.portKey, provider: target.provider, operation: 'queryCurrentStatus', ...accessMeta },
            async (recordMeta) => {
              const result = await target.queryCurrentStatus(input)
              recordMeta({
                status: result.status,
                ...(result.status === 'ready' ? { resultCount: result.data.alerts.length } : {}),
              })
              return result
            },
          )
        },
      }, target)
      return wrapped as CapabilityPortTypeMap[K]
    }
    case 'medication-list': {
      const target = port as MedicationListPort
      const wrapped: MedicationListPort = markInstrumented({
        portKey: target.portKey,
        provider: target.provider,
        queryActiveMedications(input) {
          return withNarrowPortTelemetryAsync(
            telemetry,
            { portKey: target.portKey, provider: target.provider, operation: 'queryActiveMedications', ...accessMeta },
            async (recordMeta) => {
              const result = await target.queryActiveMedications(input)
              recordMeta({
                status: result.status,
                ...(result.status === 'ready' ? { resultCount: result.data.medications.length } : {}),
              })
              return result
            },
          )
        },
      }, target)
      return wrapped as CapabilityPortTypeMap[K]
    }
    case 'payment-gate-policy': {
      const target = port as PaymentGatePolicyPort
      const wrapped: PaymentGatePolicyPort = markInstrumented({
        portKey: target.portKey,
        provider: target.provider,
        evaluatePaymentGate(input) {
          return withNarrowPortTelemetryAsync(
            telemetry,
            { portKey: target.portKey, provider: target.provider, operation: 'evaluatePaymentGate', ...accessMeta },
            async (recordMeta) => {
              const result = await target.evaluatePaymentGate(input)
              recordMeta({ status: result.status })
              return result
            },
          )
        },
      }, target)
      return wrapped as CapabilityPortTypeMap[K]
    }
    case 'charge-capture': {
      const target = port as ChargeCapturePort
      const wrapped: ChargeCapturePort = markInstrumented({
        portKey: target.portKey,
        provider: target.provider,
        isEmissionEnabled: () => target.isEmissionEnabled(),
        submitCharge(input) {
          return withNarrowPortTelemetryAsync(
            telemetry,
            { portKey: target.portKey, provider: target.provider, operation: 'submitCharge', ...accessMeta },
            async (recordMeta) => {
              const result = await target.submitCharge(input)
              recordMeta({ status: result.status })
              return result
            },
          )
        },
        lookupReceipt(input) {
          return withNarrowPortTelemetryAsync(
            telemetry,
            { portKey: target.portKey, provider: target.provider, operation: 'lookupReceipt', ...accessMeta },
            async (recordMeta) => {
              const result = await target.lookupReceipt(input)
              recordMeta({ status: result.status })
              return result
            },
          )
        },
      }, target)
      return wrapped as CapabilityPortTypeMap[K]
    }
    case 'external-clinical-write': {
      const target = port as ExternalClinicalWritePort
      const wrapped: ExternalClinicalWritePort = markInstrumented({
        portKey: target.portKey,
        provider: target.provider,
        getCapabilities() {
          return withNarrowPortTelemetryAsync(
            telemetry,
            { portKey: target.portKey, provider: target.provider, operation: 'getCapabilities', ...accessMeta },
            async (recordMeta) => {
              const result = await target.getCapabilities()
              recordMeta({
                status: result.readOnly ? 'read-only' : 'ready',
                resultCount: result.supportedWriteKinds.length,
              })
              return result
            },
          )
        },
        submitCommand(input) {
          return withNarrowPortTelemetryAsync(
            telemetry,
            { portKey: target.portKey, provider: target.provider, operation: 'submitCommand', ...accessMeta },
            async (recordMeta) => {
              const result = await target.submitCommand(input)
              recordMeta({ status: result.status })
              return result
            },
          )
        },
        lookupReceipt(input) {
          return withNarrowPortTelemetryAsync(
            telemetry,
            { portKey: target.portKey, provider: target.provider, operation: 'lookupReceipt', ...accessMeta },
            async (recordMeta) => {
              const result = await target.lookupReceipt(input)
              recordMeta({ status: result.status })
              return result
            },
          )
        },
        handshake(input) {
          return withNarrowPortTelemetryAsync(
            telemetry,
            { portKey: target.portKey, provider: target.provider, operation: 'handshake', ...accessMeta },
            async (recordMeta) => {
              const result = await target.handshake(input)
              recordMeta({ status: result.status })
              return result
            },
          )
        },
        pollStatusUpdates(input) {
          return withNarrowPortTelemetryAsync(
            telemetry,
            { portKey: target.portKey, provider: target.provider, operation: 'pollStatusUpdates', ...accessMeta },
            async (recordMeta) => {
              const result = await target.pollStatusUpdates(input)
              recordMeta({
                status: result.status,
                ...(result.status === 'ready' ? { resultCount: result.events.length } : {}),
              })
              return result
            },
          )
        },
      }, target)
      return wrapped as CapabilityPortTypeMap[K]
    }
    case 'external-evidence-source': {
      const target = port as ExternalEvidenceSourcePort
      const wrapped: ExternalEvidenceSourcePort = markInstrumented({
        portKey: target.portKey,
        provider: target.provider,
        ...(target.attachVisibleHistoryReader === undefined
          ? {}
          : {
              attachVisibleHistoryReader: (reader) => {
                target.attachVisibleHistoryReader!(reader)
              },
            }),
        queryPatientEvidence(input) {
          return withNarrowPortTelemetry(
            telemetry,
            { portKey: target.portKey, provider: target.provider, operation: 'queryPatientEvidence', ...accessMeta },
            (recordMeta) => {
              const result = target.queryPatientEvidence(input)
              recordMeta({
                status: result.status,
                ...(result.status === 'ready'
                  ? { resultCount: result.visibleHistoryRecords.length + result.ingestedObservations.length }
                  : {}),
              })
              return result
            },
          )
        },
      }, target)
      return wrapped as CapabilityPortTypeMap[K]
    }
    case 'patient-channel': {
      const target = port as PatientChannelPort
      const wrapped: PatientChannelPort = markInstrumented({
        portKey: target.portKey,
        provider: target.provider,
        sendNotification(input) {
          return withNarrowPortTelemetryAsync(
            telemetry,
            { portKey: target.portKey, provider: target.provider, operation: 'sendNotification', ...accessMeta },
            async (recordMeta) => {
              const result = await target.sendNotification(input)
              recordMeta({ status: result.status })
              return result
            },
          )
        },
        initiateOutboundCall(input) {
          return withNarrowPortTelemetryAsync(
            telemetry,
            { portKey: target.portKey, provider: target.provider, operation: 'initiateOutboundCall', ...accessMeta },
            async (recordMeta) => {
              const result = await target.initiateOutboundCall(input)
              recordMeta({ status: result.status })
              return result
            },
          )
        },
        verifyInboundCallbackSignature(input) {
          return withNarrowPortTelemetryAsync(
            telemetry,
            { portKey: target.portKey, provider: target.provider, operation: 'verifyInboundCallbackSignature', ...accessMeta },
            async (recordMeta) => {
              const result = await target.verifyInboundCallbackSignature(input)
              recordMeta({ status: result.valid ? 'valid' : result.reasonCode })
              return result
            },
          )
        },
        parseVerifiedCallback(input) {
          return withNarrowPortTelemetry(
            telemetry,
            { portKey: target.portKey, provider: target.provider, operation: 'parseVerifiedCallback', ...accessMeta },
            (recordMeta) => {
              const result = target.parseVerifiedCallback(input)
              recordMeta({ status: result.status })
              return result
            },
          )
        },
      }, target)
      return wrapped as CapabilityPortTypeMap[K]
    }
  }
}

/**
 * 在内核 `PortRegistry` 注册边界自动识别 11 个标准窄能力端口令牌并挂载遥测包装，
 * 零侵入覆盖全部内置提供方、外部参考适配器与未接入占位。
 */
export function instrumentCapabilityPortByToken<T>(
  token: PortToken<T>,
  implementation: T,
  telemetry: ClinMeshTelemetry | undefined,
  capabilityBindings?: CapabilityBindings,
): T {
  if (telemetry === undefined || typeof implementation !== 'object' || implementation === null) {
    return implementation
  }
  if (!isCapabilityPortKey(token.id)) {
    return implementation
  }
  const portKey = token.id
  const canonicalToken = CAPABILITY_PORT_TOKENS[portKey]
  if ((token as PortToken<unknown>) !== (canonicalToken as PortToken<unknown>)) {
    return implementation
  }
  const accessLevel = capabilityBindings?.[portKey]?.accessLevel
  const options = accessLevel === undefined ? {} : { accessLevel }
  const wrapped = instrumentCapabilityPort(
    portKey,
    implementation as unknown as CapabilityPortTypeMap[typeof portKey],
    telemetry,
    options,
  )
  return wrapped as unknown as T
}
