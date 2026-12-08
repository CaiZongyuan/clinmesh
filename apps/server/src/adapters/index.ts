import {
  CAPABILITY_PORT_TOKENS,
  CHARGE_CAPTURE_PORT,
  CRITICAL_ALERT_STATUS_PORT,
  DIAGNOSTIC_REPORT_FEED_PORT,
  EXTERNAL_CLINICAL_WRITE_PORT,
  EXTERNAL_EVIDENCE_SOURCE_PORT,
  MEDICATION_LIST_PORT,
  PATIENT_CHANNEL_PORT,
  PATIENT_ENCOUNTER_FEED_PORT,
  PAYMENT_GATE_POLICY_PORT,
  SERVICE_REQUEST_FEED_PORT,
  STAFF_IDENTITY_PORT,
} from '../kernel/index.ts'
import type { ExternalAdapterBinding } from '../runtime.ts'
import {
  createReferenceDiagnosticReportFeedAdapter,
  createReferencePatientEncounterFeedAdapter,
  createReferenceServiceRequestFeedAdapter,
  type ReferenceDiagnosticReportFeedAdapter,
  type ReferencePatientEncounterFeedAdapter,
  type ReferenceServiceRequestFeedAdapter,
} from './inbound-feed-adapters.ts'
import {
  createReferenceCriticalAlertStatusAdapter,
  type ReferenceCriticalAlertStatusAdapter,
} from './inbound-status-adapters.ts'
import {
  createReferencePatientChannelAdapter,
  type ReferencePatientChannelAdapter,
} from './outbound-notification-adapters.ts'
import {
  createReferenceChargeCaptureAdapter,
  createReferenceExternalClinicalWriteAdapter,
  type ReferenceChargeCaptureAdapter,
  type ReferenceExternalClinicalWriteAdapter,
} from './outbound-write-adapters.ts'
import {
  createReferenceExternalEvidenceSourceAdapter,
  createReferenceMedicationListAdapter,
  createReferencePaymentGatePolicyAdapter,
  createReferenceStaffIdentityAdapter,
  type ReferenceExternalEvidenceSourceAdapter,
  type ReferenceMedicationListAdapter,
  type ReferencePaymentGatePolicyAdapter,
  type ReferenceStaffIdentityAdapter,
} from './sync-query-adapters.ts'

export {
  ProgrammableFaultController,
  faultToSyncQueryUnknown,
  type AdapterFaultKind,
  type ProgrammedAdapterFault,
} from './fault-injector.ts'
export {
  createReferenceExternalEvidenceSourceAdapter,
  createReferenceMedicationListAdapter,
  createReferencePaymentGatePolicyAdapter,
  createReferenceStaffIdentityAdapter,
  type CreateReferenceExternalEvidenceSourceAdapterOptions,
  type CreateReferenceMedicationListAdapterOptions,
  type CreateReferencePaymentGatePolicyAdapterOptions,
  type CreateReferenceStaffIdentityAdapterOptions,
  type ReferenceExternalEvidenceSourceAdapter,
  type ReferenceMedicationListAdapter,
  type ReferencePaymentGatePolicyAdapter,
  type ReferenceStaffIdentityAdapter,
} from './sync-query-adapters.ts'
export {
  createReferenceDiagnosticReportFeedAdapter,
  createReferencePatientEncounterFeedAdapter,
  createReferenceServiceRequestFeedAdapter,
  type AuthoritativeRecordEntry,
  type DiagnosticReportFeedEnvelope,
  type PatientEncounterFeedEnvelope,
  type ProgrammableInboundFeedController,
  type ReferenceDiagnosticReportFeedAdapter,
  type ReferenceInboundFeedOptions,
  type ReferencePatientEncounterFeedAdapter,
  type ReferenceServiceRequestFeedAdapter,
  type ServiceRequestFeedEnvelope,
} from './inbound-feed-adapters.ts'
export {
  createReferenceCriticalAlertStatusAdapter,
  type CreateReferenceCriticalAlertStatusAdapterOptions,
  type ReferenceCriticalAlertStatusAdapter,
} from './inbound-status-adapters.ts'
export {
  createReferenceChargeCaptureAdapter,
  createReferenceExternalClinicalWriteAdapter,
  type CreateReferenceChargeCaptureAdapterOptions,
  type CreateReferenceExternalClinicalWriteAdapterOptions,
  type ReferenceChargeCaptureAdapter,
  type ReferenceExternalClinicalWriteAdapter,
} from './outbound-write-adapters.ts'
export {
  createReferencePatientChannelAdapter,
  type CreateReferencePatientChannelAdapterOptions,
  type ReferencePatientChannelAdapter,
  type ReferencePatientChannelKeyMaterial,
} from './outbound-notification-adapters.ts'

/**
 * Re-export of the single kernel-level registry of all 11 capability port tokens
 * keyed 1:1 by `CAPABILITY_PORT_KEYS`.
 */
export const NARROW_PORT_TOKENS = CAPABILITY_PORT_TOKENS

export interface ReferenceNarrowPortAdapterSuite {
  readonly staffIdentity: ReferenceStaffIdentityAdapter
  readonly patientEncounterFeed: ReferencePatientEncounterFeedAdapter
  readonly serviceRequestFeed: ReferenceServiceRequestFeedAdapter
  readonly diagnosticReportFeed: ReferenceDiagnosticReportFeedAdapter
  readonly criticalAlertStatus: ReferenceCriticalAlertStatusAdapter
  readonly medicationList: ReferenceMedicationListAdapter
  readonly paymentGatePolicy: ReferencePaymentGatePolicyAdapter
  readonly chargeCapture: ReferenceChargeCaptureAdapter
  readonly externalClinicalWrite: ReferenceExternalClinicalWriteAdapter
  readonly externalEvidenceSource: ReferenceExternalEvidenceSourceAdapter
  readonly patientChannel: ReferencePatientChannelAdapter
  readonly bindings: readonly ExternalAdapterBinding[]
}

/**
 * Constructs programmable reference external adapters for all 11 narrow ports
 * together with `ExternalAdapterBinding[]` ready for `createClinMeshRuntime({ ..., assembly: { externalPorts } })`.
 */
export function createReferenceNarrowPortAdapterSuite(options: {
  readonly now?: (() => Date) | undefined
  readonly providerModuleId?: string | undefined
} = {}): ReferenceNarrowPortAdapterSuite {
  const providerModuleId = options.providerModuleId ?? 'reference-external-adapters'
  const clockOpt = options.now === undefined ? {} : { now: options.now }

  const staffIdentity = createReferenceStaffIdentityAdapter(clockOpt)
  const patientEncounterFeed = createReferencePatientEncounterFeedAdapter(clockOpt)
  const serviceRequestFeed = createReferenceServiceRequestFeedAdapter(clockOpt)
  const diagnosticReportFeed = createReferenceDiagnosticReportFeedAdapter(clockOpt)
  const criticalAlertStatus = createReferenceCriticalAlertStatusAdapter(clockOpt)
  const medicationList = createReferenceMedicationListAdapter(clockOpt)
  const paymentGatePolicy = createReferencePaymentGatePolicyAdapter(clockOpt)
  const chargeCapture = createReferenceChargeCaptureAdapter(clockOpt)
  const externalClinicalWrite = createReferenceExternalClinicalWriteAdapter(clockOpt)
  const externalEvidenceSource = createReferenceExternalEvidenceSourceAdapter(clockOpt)
  const patientChannel = createReferencePatientChannelAdapter(clockOpt)

  const bindings: ExternalAdapterBinding[] = [
    { token: STAFF_IDENTITY_PORT, implementation: staffIdentity, providerModuleId },
    { token: PATIENT_ENCOUNTER_FEED_PORT, implementation: patientEncounterFeed, providerModuleId },
    { token: SERVICE_REQUEST_FEED_PORT, implementation: serviceRequestFeed, providerModuleId },
    { token: DIAGNOSTIC_REPORT_FEED_PORT, implementation: diagnosticReportFeed, providerModuleId },
    { token: CRITICAL_ALERT_STATUS_PORT, implementation: criticalAlertStatus, providerModuleId },
    { token: MEDICATION_LIST_PORT, implementation: medicationList, providerModuleId },
    { token: PAYMENT_GATE_POLICY_PORT, implementation: paymentGatePolicy, providerModuleId },
    { token: CHARGE_CAPTURE_PORT, implementation: chargeCapture, providerModuleId },
    { token: EXTERNAL_CLINICAL_WRITE_PORT, implementation: externalClinicalWrite, providerModuleId },
    { token: EXTERNAL_EVIDENCE_SOURCE_PORT, implementation: externalEvidenceSource, providerModuleId },
    { token: PATIENT_CHANNEL_PORT, implementation: patientChannel, providerModuleId },
  ]

  return {
    staffIdentity,
    patientEncounterFeed,
    serviceRequestFeed,
    diagnosticReportFeed,
    criticalAlertStatus,
    medicationList,
    paymentGatePolicy,
    chargeCapture,
    externalClinicalWrite,
    externalEvidenceSource,
    patientChannel,
    bindings,
  }
}
