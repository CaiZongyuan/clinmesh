import {
  externalEvidenceQueryInputSchema,
  externalEvidenceQueryResultSchema,
  medicationListQueryInputSchema,
  medicationListQueryResultSchema,
  paymentGatePolicyQueryInputSchema,
  paymentGatePolicyQueryResultSchema,
  staffIdentityQueryInputSchema,
  staffIdentityQueryResultSchema,
  type ExternalEvidenceQueryInputContract,
  type ExternalEvidenceQueryResultStrict,
  type ExternalEvidenceSourcePort,
  type ExternalIngestedObservationRecordContract,
  type ExternalVisibleHistoryRecordContract,
  type MedicationListItem,
  type MedicationListPort,
  type MedicationListQueryInput,
  type MedicationListQueryResult,
  type PaymentGatePolicyDecision,
  type PaymentGatePolicyPort,
  type PaymentGatePolicyQueryInput,
  type PaymentGatePolicyQueryResult,
  type StaffIdentityPort,
  type StaffIdentityQueryInput,
  type StaffIdentityQueryResult,
  type StaffIdentityRecord,
} from '@clinmesh/contracts/narrow-ports'
import { canonicalJsonHash } from '../kernel/index.ts'
import {
  ProgrammableFaultController,
  faultToSyncQueryUnknown,
  type ProgrammedAdapterFault,
} from './fault-injector.ts'

// ── 1. staff-identity reference adapter ──────────────────────────────────────

export interface ReferenceStaffIdentityAdapter extends StaffIdentityPort {
  readonly faults: ProgrammableFaultController
  upsertStaff(record: StaffIdentityRecord): void
  deactivateStaff(externalStaffIdOrActorId: string, updatedAt?: string): void
}

export interface CreateReferenceStaffIdentityAdapterOptions {
  readonly sourceSystem?: string | undefined
  readonly initialStaff?: readonly StaffIdentityRecord[] | undefined
  readonly now?: (() => Date) | undefined
}

export function createReferenceStaffIdentityAdapter(
  options: CreateReferenceStaffIdentityAdapterOptions = {},
): ReferenceStaffIdentityAdapter {
  const sourceSystem = options.sourceSystem ?? 'reference-hospital-iam'
  const now = options.now ?? (() => new Date())
  const faults = new ProgrammableFaultController()
  const directory = new Map<string, StaffIdentityRecord>()

  const storeRecord = (record: StaffIdentityRecord): void => {
    directory.set(record.actorId, record)
  }

  for (const record of options.initialStaff ?? []) {
    storeRecord(record)
  }

  return {
    portKey: 'staff-identity',
    provider: 'external-adapter',
    faults,
    upsertStaff(record: StaffIdentityRecord): void {
      storeRecord(record)
    },
    deactivateStaff(identifier: string, updatedAt?: string): void {
      for (const [key, record] of directory) {
        if (
          record.actorId === identifier
          || record.externalStaffId === identifier
          || record.practitionerId === identifier
        ) {
          directory.set(key, {
            ...record,
            active: false,
            updatedAt: updatedAt ?? now().toISOString(),
            roles: record.roles.map(role => ({ ...role, active: false })),
          })
        }
      }
    },
    async resolveStaffIdentity(rawInput: StaffIdentityQueryInput): Promise<StaffIdentityQueryResult> {
      const input = staffIdentityQueryInputSchema.parse(rawInput)
      const fault = faults.consumeFault('resolveStaffIdentity')
      if (fault !== undefined) {
        return staffIdentityQueryResultSchema.parse(faultToSyncQueryUnknown(fault))
      }

      const candidates = [...directory.values()]
      const normalizedEmail = input.email?.trim().toLowerCase()
      const matched = candidates.find((record) => {
        if (input.actorId !== undefined && record.actorId !== input.actorId) return false
        if (input.practitionerId !== undefined && record.practitionerId !== input.practitionerId) return false
        if (input.externalStaffId !== undefined && record.externalStaffId !== input.externalStaffId) return false
        if (normalizedEmail !== undefined) {
          if (record.email === undefined || record.email.trim().toLowerCase() !== normalizedEmail) {
            return false
          }
        }
        if (input.requestedRoleCode !== undefined && !record.roles.some(r => r.roleCode === input.requestedRoleCode)) {
          return false
        }
        return true
      })

      const retrievedAt = now().toISOString()
      if (matched === undefined) {
        return staffIdentityQueryResultSchema.parse({
          status: 'ready',
          provider: 'external-adapter',
          retrievedAt,
          sourceSystem: input.sourceSystem ?? sourceSystem,
          data: {
            matched: false,
            staff: null,
          },
        })
      }

      return staffIdentityQueryResultSchema.parse({
        status: 'ready',
        provider: 'external-adapter',
        retrievedAt,
        sourceSystem: input.sourceSystem ?? sourceSystem,
        data: {
          matched: true,
          staff: matched,
        },
      })
    },
  }
}

// ── 2. medication-list reference adapter ─────────────────────────────────────

export interface ReferenceMedicationListAdapter extends MedicationListPort {
  readonly faults: ProgrammableFaultController
  setPatientMedications(patientId: string, items: readonly MedicationListItem[]): void
  clearPatientMedications(patientId: string): void
}

export interface CreateReferenceMedicationListAdapterOptions {
  readonly sourceSystem?: string | undefined
  readonly initialByPatient?: Readonly<Record<string, readonly MedicationListItem[]>> | undefined
  readonly now?: (() => Date) | undefined
}

export function createReferenceMedicationListAdapter(
  options: CreateReferenceMedicationListAdapterOptions = {},
): ReferenceMedicationListAdapter {
  const sourceSystem = options.sourceSystem ?? 'reference-hospital-pharmacy'
  const now = options.now ?? (() => new Date())
  const faults = new ProgrammableFaultController()
  const byPatient = new Map<string, MedicationListItem[]>()

  for (const [patientId, items] of Object.entries(options.initialByPatient ?? {})) {
    byPatient.set(patientId, [...items])
  }

  return {
    portKey: 'medication-list',
    provider: 'external-adapter',
    faults,
    setPatientMedications(patientId: string, items: readonly MedicationListItem[]): void {
      byPatient.set(patientId, [...items])
    },
    clearPatientMedications(patientId: string): void {
      byPatient.set(patientId, [])
    },
    async queryActiveMedications(
      rawInput: MedicationListQueryInput,
    ): Promise<MedicationListQueryResult> {
      const input = medicationListQueryInputSchema.parse(rawInput)
      const fault = faults.consumeFault('queryActiveMedications')
      if (fault !== undefined) {
        // Never return an empty array on timeout / upstream failure!
        return medicationListQueryResultSchema.parse(faultToSyncQueryUnknown(fault))
      }

      const rawItems = byPatient.get(input.patientId) ?? []
      const includeStopped = input.includeStopped === true
      const includePatientSupplied = input.includePatientSupplied !== false
      const projectedItems: MedicationListItem[] = []
      if (input.asOf !== undefined) {
        const asOfMs = Date.parse(input.asOf)
        for (const item of rawItems) {
          if (item.authoredOn === undefined) {
            return medicationListQueryResultSchema.parse({
              status: 'unknown',
              provider: 'external-adapter',
              errorCode: 'invalid-response',
              retryable: false,
              reason: `参考适配器记录 "${item.medicationOrderId}" 缺少 authoredOn，无法确定 asOf=${input.asOf} 时刻的历史状态`,
            })
          }
          if (Date.parse(item.authoredOn) > asOfMs) {
            continue
          }
          if (
            item.status === 'completed'
            || item.status === 'stopped'
            || item.status === 'cancelled'
            || item.status === 'entered-in-error'
          ) {
            if (item.stoppedAt === undefined) {
              return medicationListQueryResultSchema.parse({
                status: 'unknown',
                provider: 'external-adapter',
                errorCode: 'invalid-response',
                retryable: false,
                reason: `参考适配器记录 "${item.medicationOrderId}" 缺少 stoppedAt，无法确定 asOf=${input.asOf} 时刻是否已结束`,
              })
            }
            if (Date.parse(item.stoppedAt) > asOfMs) {
              const { stoppedAt: _omitted, ...rest } = item
              projectedItems.push({ ...rest, status: 'active' })
              continue
            }
          }
          projectedItems.push(item)
        }
      } else {
        projectedItems.push(...rawItems)
      }
      const filtered = projectedItems.filter((item) => {
        if (!includePatientSupplied && item.sourceOrigin === 'patient-supplied') return false
        if (
          !includeStopped
          && (
            item.status === 'completed'
            || item.status === 'stopped'
            || item.status === 'cancelled'
            || item.status === 'entered-in-error'
          )
        ) {
          return false
        }
        return true
      })

      const nowIso = now().toISOString()
      const snapshotHash = canonicalJsonHash({
        patientId: input.patientId,
        medications: filtered,
      })

      return medicationListQueryResultSchema.parse({
        status: 'ready',
        provider: 'external-adapter',
        retrievedAt: nowIso,
        sourceSystem,
        data: {
          patientId: input.patientId,
          medications: filtered,
          snapshotHash,
          authoritativeAsOf: input.asOf ?? nowIso,
        },
      })
    },
  }
}

// ── 3. payment-gate-policy reference adapter ─────────────────────────────────

export interface ReferencePaymentGatePolicyAdapter extends PaymentGatePolicyPort {
  readonly faults: ProgrammableFaultController
  setDefaultDecision(decision: PaymentGatePolicyDecision): void
  setRequestDecision(requestId: string, decision: PaymentGatePolicyDecision): void
}

export interface CreateReferencePaymentGatePolicyAdapterOptions {
  readonly sourceSystem?: string | undefined
  readonly defaultDecision?: PaymentGatePolicyDecision | undefined
  readonly now?: (() => Date) | undefined
}

export function createReferencePaymentGatePolicyAdapter(
  options: CreateReferencePaymentGatePolicyAdapterOptions = {},
): ReferencePaymentGatePolicyAdapter {
  const sourceSystem = options.sourceSystem ?? 'reference-hospital-billing-gate'
  const now = options.now ?? (() => new Date())
  const faults = new ProgrammableFaultController()
  let defaultDecision: PaymentGatePolicyDecision = options.defaultDecision ?? {
    policy: 'external',
    gateDecision: 'pass',
    paymentStatus: 'not-applicable',
    requiresLocalPayment: false,
    reasonZh: '参考外部适配器默认返回 external 放行',
  }
  const byRequestId = new Map<string, PaymentGatePolicyDecision>()

  return {
    portKey: 'payment-gate-policy',
    provider: 'external-adapter',
    faults,
    setDefaultDecision(decision: PaymentGatePolicyDecision): void {
      defaultDecision = decision
    },
    setRequestDecision(requestId: string, decision: PaymentGatePolicyDecision): void {
      byRequestId.set(requestId, decision)
    },
    async evaluatePaymentGate(
      rawInput: PaymentGatePolicyQueryInput,
    ): Promise<PaymentGatePolicyQueryResult> {
      const input = paymentGatePolicyQueryInputSchema.parse(rawInput)
      const fault = faults.consumeFault('evaluatePaymentGate')
      if (fault !== undefined) {
        return paymentGatePolicyQueryResultSchema.parse(faultToSyncQueryUnknown(fault))
      }

      const decision = (input.requestId !== undefined ? byRequestId.get(input.requestId) : undefined)
        ?? defaultDecision

      return paymentGatePolicyQueryResultSchema.parse({
        status: 'ready',
        provider: 'external-adapter',
        retrievedAt: now().toISOString(),
        sourceSystem,
        data: decision,
      })
    },
  }
}

// ── 4. external-evidence-source reference adapter ────────────────────────────

export interface ReferenceExternalEvidenceSourceAdapter extends ExternalEvidenceSourcePort {
  readonly faults: ProgrammableFaultController
  setPatientEvidence(
    patientId: string,
    records: {
      readonly visibleHistoryRecords?: readonly ExternalVisibleHistoryRecordContract[] | undefined
      readonly ingestedObservations?: readonly ExternalIngestedObservationRecordContract[] | undefined
    },
  ): void
  enqueueQueryFault(fault: ProgrammedAdapterFault): void
}

export interface CreateReferenceExternalEvidenceSourceAdapterOptions {
  readonly sourceSystem?: string | undefined
  readonly now?: (() => Date) | undefined
}

export function createReferenceExternalEvidenceSourceAdapter(
  options: CreateReferenceExternalEvidenceSourceAdapterOptions = {},
): ReferenceExternalEvidenceSourceAdapter {
  const sourceSystem = options.sourceSystem ?? 'reference-regional-cdr'
  const now = options.now ?? (() => new Date())
  const faults = new ProgrammableFaultController()
  const store = new Map<
    string,
    {
      readonly visibleHistoryRecords: readonly ExternalVisibleHistoryRecordContract[]
      readonly ingestedObservations: readonly ExternalIngestedObservationRecordContract[]
    }
  >()

  return {
    portKey: 'external-evidence-source',
    provider: 'external-adapter',
    faults,
    setPatientEvidence(patientId, records): void {
      store.set(patientId, {
        visibleHistoryRecords: [...(records.visibleHistoryRecords ?? [])],
        ingestedObservations: [...(records.ingestedObservations ?? [])],
      })
    },
    enqueueQueryFault(fault: ProgrammedAdapterFault): void {
      faults.enqueueFault('queryPatientEvidence', fault)
    },
    queryPatientEvidence(rawInput: ExternalEvidenceQueryInputContract): ExternalEvidenceQueryResultStrict {
      const input = externalEvidenceQueryInputSchema.parse(rawInput)
      const fault = faults.consumeFault('queryPatientEvidence')
      if (fault !== undefined) {
        return externalEvidenceQueryResultSchema.parse(faultToSyncQueryUnknown(fault))
      }
      const bucket = store.get(input.subject.patientId)
      const scope = input.scope ?? 'all'
      return externalEvidenceQueryResultSchema.parse({
        status: 'ready',
        provider: 'external-adapter',
        retrievedAt: now().toISOString(),
        sourceSystem,
        visibleHistoryRecords: scope === 'ingested-only' ? [] : [...(bucket?.visibleHistoryRecords ?? [])],
        ingestedObservations: scope === 'visible-history-only' ? [] : [...(bucket?.ingestedObservations ?? [])],
      })
    },
  }
}
