import {
  chargeCaptureSubmitInputSchema,
  compareMonotonicStateSequence,
  externalClinicalWriteCapabilitiesSchema,
  externalClinicalWriteDownstreamStateSchema,
  externalClinicalWriteStatusPollResultSchema,
  externalClinicalWriteSubmitInputSchema,
  inboundFeedPullInputSchema,
  inboundStatusHandshakeInputSchema,
  inboundStatusHandshakeResultSchema,
  outboundWriteReceiptLookupInputSchema,
  outboundWriteReceiptLookupResultSchema,
  outboundWriteSubmitResultSchema,
  resolveInboundFeedAfterSequence,
  type ChargeCapturePort,
  type ChargeCaptureSubmitInput,
  type ExternalClinicalWriteCapabilities,
  type ExternalClinicalWriteDownstreamState,
  type ExternalClinicalWriteKind,
  type ExternalClinicalWritePort,
  type ExternalClinicalWriteStatusEnvelope,
  type ExternalClinicalWriteStatusPollResult,
  type ExternalClinicalWriteSubmitInput,
  type InboundFeedPullInput,
  type InboundStatusHandshakeInput,
  type InboundStatusHandshakeResult,
  type OutboundWriteReceiptLookupInput,
  type OutboundWriteReceiptLookupResult,
  type OutboundWriteSubmitResult,
} from '@clinmesh/contracts/narrow-ports'
import { canonicalJsonHash } from '../kernel/index.ts'
import {
  ProgrammableFaultController,
  faultToSyncQueryUnknown,
} from './fault-injector.ts'

// ── 1. charge-capture reference adapter (disabled / sends nothing by default) ─

export interface ReferenceChargeCaptureAdapter extends ChargeCapturePort {
  readonly faults: ProgrammableFaultController
  setEmissionEnabled(enabled: boolean): void
  listSubmittedCharges(): readonly {
    readonly idempotencyKey: string
    readonly externalReceiptId: string
    readonly input: ChargeCaptureSubmitInput
    readonly recordedAt: string
  }[]
  programRejection(idempotencyKey: string, rejection: {
    readonly rejectionCode: string
    readonly reason: string
    readonly retryable?: boolean | undefined
  }): void
  settlePendingReceipt(
    idempotencyKey: string,
    outcome: {
      readonly submitStatus: 'submitted' | 'rejected'
      readonly externalReceiptId?: string | undefined
      readonly rejectionCode?: string | undefined
      readonly reason?: string | undefined
    },
  ): void
}

export interface CreateReferenceChargeCaptureAdapterOptions {
  /** Default `false`: sends nothing by default unless explicitly enabled. */
  readonly enabled?: boolean | undefined
  readonly now?: (() => Date) | undefined
}

interface StoredChargeEntry {
  readonly payloadHash: string
  readonly state: 'submitted' | 'rejected' | 'pending'
  readonly externalReceiptId?: string | undefined
  readonly rejectionCode?: string | undefined
  readonly reason?: string | undefined
  readonly recordedAt: string
  readonly input: ChargeCaptureSubmitInput
}

export function createReferenceChargeCaptureAdapter(
  options: CreateReferenceChargeCaptureAdapterOptions = {},
): ReferenceChargeCaptureAdapter {
  let enabled = options.enabled === true
  const now = options.now ?? (() => new Date())
  const faults = new ProgrammableFaultController()
  const ledger = new Map<string, StoredChargeEntry>()
  const programmedRejections = new Map<string, {
    readonly rejectionCode: string
    readonly reason: string
    readonly retryable: boolean
  }>()
  let seq = 0

  return {
    portKey: 'charge-capture',
    provider: 'external-adapter',
    faults,
    isEmissionEnabled(): boolean {
      return enabled
    },
    setEmissionEnabled(next: boolean): void {
      enabled = next
    },
    listSubmittedCharges() {
      const result: Array<{
        readonly idempotencyKey: string
        readonly externalReceiptId: string
        readonly input: ChargeCaptureSubmitInput
        readonly recordedAt: string
      }> = []
      for (const [idempotencyKey, entry] of ledger) {
        if (entry.state === 'submitted' && entry.externalReceiptId !== undefined) {
          result.push({
            idempotencyKey,
            externalReceiptId: entry.externalReceiptId,
            input: entry.input,
            recordedAt: entry.recordedAt,
          })
        }
      }
      return result
    },
    programRejection(idempotencyKey, rejection): void {
      programmedRejections.set(idempotencyKey, {
        rejectionCode: rejection.rejectionCode,
        reason: rejection.reason,
        retryable: rejection.retryable ?? false,
      })
    },
    settlePendingReceipt(idempotencyKey, outcome): void {
      const existing = ledger.get(idempotencyKey)
      if (existing === undefined) {
        throw new Error(`No charge receipt entry found for idempotencyKey "${idempotencyKey}"`)
      }
      const externalReceiptId = outcome.submitStatus === 'submitted'
        ? (outcome.externalReceiptId ?? existing.externalReceiptId ?? `ext-charge-settled-${++seq}`)
        : outcome.externalReceiptId
      ledger.set(idempotencyKey, {
        ...existing,
        state: outcome.submitStatus,
        ...(externalReceiptId === undefined ? {} : { externalReceiptId }),
        ...(outcome.rejectionCode === undefined ? {} : { rejectionCode: outcome.rejectionCode }),
        ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
        recordedAt: now().toISOString(),
      })
    },
    async submitCharge(rawInput: ChargeCaptureSubmitInput): Promise<OutboundWriteSubmitResult> {
      const input = chargeCaptureSubmitInputSchema.parse(rawInput)
      if (!enabled) {
        return outboundWriteSubmitResultSchema.parse({
          status: 'unsupported',
          provider: 'external-adapter',
          idempotencyKey: input.idempotencyKey,
          reason: 'charge-capture 默认不发送外部计费事件，需显式开启后方可执行',
          reconciliationState: 'none',
        })
      }

      const payloadHash = canonicalJsonHash({
        workspaceId: input.workspaceId,
        epoch: input.epoch,
        patientId: input.patientId,
        encounterId: input.encounterId,
        action: input.action,
        originalChargeId: input.originalChargeId ?? null,
        items: input.items,
      })
      const existing = ledger.get(input.idempotencyKey)
      if (existing !== undefined) {
        if (existing.payloadHash !== payloadHash) {
          return outboundWriteSubmitResultSchema.parse({
            status: 'rejected',
            provider: 'external-adapter',
            idempotencyKey: input.idempotencyKey,
            rejectionCode: 'IDEMPOTENCY_KEY_CONFLICT',
            reason: '原幂等键已关联不同计费载荷，严禁复用或覆盖',
            retryable: false,
            reconciliationState: 'none',
          })
        }
        if (existing.state === 'submitted' && existing.externalReceiptId !== undefined) {
          return outboundWriteSubmitResultSchema.parse({
            status: 'submitted',
            provider: 'external-adapter',
            idempotencyKey: input.idempotencyKey,
            externalReceiptId: existing.externalReceiptId,
            acceptedAt: existing.recordedAt,
            reconciliationState: 'none',
            replayed: true,
          })
        }
        if (existing.state === 'pending') {
          return outboundWriteSubmitResultSchema.parse({
            status: 'unknown',
            provider: 'external-adapter',
            idempotencyKey: input.idempotencyKey,
            errorCode: 'ambiguous-response',
            reason: '计费请求处于对账冻结态，请先按原幂等键查询回执',
            reconciliationState: 'reconciliation-frozen',
            mustLookupByOriginalKey: true,
          })
        }
        if (existing.state === 'rejected') {
          return outboundWriteSubmitResultSchema.parse({
            status: 'rejected',
            provider: 'external-adapter',
            idempotencyKey: input.idempotencyKey,
            rejectionCode: existing.rejectionCode ?? 'REJECTED',
            reason: existing.reason ?? '计费请求已被对端拒绝',
            retryable: false,
            reconciliationState: 'none',
          })
        }
      }

      const fault = faults.consumeFault('submitCharge')
      if (fault !== undefined) {
        const recordedAt = now().toISOString()
        if (fault.kind === 'ambiguous-write-committed') {
          seq += 1
          ledger.set(input.idempotencyKey, {
            payloadHash,
            state: 'submitted',
            externalReceiptId: `ext-charge-${seq}`,
            recordedAt,
            input,
          })
          return outboundWriteSubmitResultSchema.parse({
            status: 'unknown',
            provider: 'external-adapter',
            idempotencyKey: input.idempotencyKey,
            errorCode: 'timeout',
            reason: fault.reason ?? '计费提交超时，远端状态不明，进入对账冻结（请按原幂等键查询回执）',
            reconciliationState: 'reconciliation-frozen',
            mustLookupByOriginalKey: true,
          })
        }
        if (fault.kind === 'ambiguous-write-pending') {
          ledger.set(input.idempotencyKey, {
            payloadHash,
            state: 'pending',
            recordedAt,
            input,
          })
          return outboundWriteSubmitResultSchema.parse({
            status: 'unknown',
            provider: 'external-adapter',
            idempotencyKey: input.idempotencyKey,
            errorCode: 'ambiguous-response',
            reason: fault.reason ?? '计费接口返回挂起态，进入对账冻结',
            reconciliationState: 'reconciliation-frozen',
            mustLookupByOriginalKey: true,
          })
        }
        return outboundWriteSubmitResultSchema.parse({
          status: 'unknown',
          provider: 'external-adapter',
          idempotencyKey: input.idempotencyKey,
          errorCode: fault.kind === 'timeout' ? 'timeout' : 'upstream-unavailable',
          reason: fault.reason ?? '外部计费接口超时或不可用，结果不明，进入对账冻结',
          reconciliationState: 'reconciliation-frozen',
          mustLookupByOriginalKey: true,
        })
      }

      const programmedReject = programmedRejections.get(input.idempotencyKey)
      if (programmedReject !== undefined) {
        ledger.set(input.idempotencyKey, {
          payloadHash,
          state: 'rejected',
          rejectionCode: programmedReject.rejectionCode,
          reason: programmedReject.reason,
          recordedAt: now().toISOString(),
          input,
        })
        return outboundWriteSubmitResultSchema.parse({
          status: 'rejected',
          provider: 'external-adapter',
          idempotencyKey: input.idempotencyKey,
          rejectionCode: programmedReject.rejectionCode,
          reason: programmedReject.reason,
          retryable: programmedReject.retryable,
          reconciliationState: 'none',
        })
      }

      seq += 1
      const recordedAt = now().toISOString()
      const externalReceiptId = `ext-charge-${seq}`
      ledger.set(input.idempotencyKey, {
        payloadHash,
        state: 'submitted',
        externalReceiptId,
        recordedAt,
        input,
      })

      return outboundWriteSubmitResultSchema.parse({
        status: 'submitted',
        provider: 'external-adapter',
        idempotencyKey: input.idempotencyKey,
        externalReceiptId,
        acceptedAt: recordedAt,
        externalStatus: 'accepted',
        reconciliationState: 'none',
      })
    },
    async lookupReceipt(
      rawInput: OutboundWriteReceiptLookupInput,
    ): Promise<OutboundWriteReceiptLookupResult> {
      const input = outboundWriteReceiptLookupInputSchema.parse(rawInput)
      const fault = faults.consumeFault('lookupReceipt')
      if (fault !== undefined) {
        const mapped = faultToSyncQueryUnknown(fault)
        return outboundWriteReceiptLookupResultSchema.parse({
          status: 'unknown',
          provider: 'external-adapter',
          idempotencyKey: input.idempotencyKey,
          errorCode: mapped.errorCode,
          reason: mapped.reason,
          retryable: mapped.retryable,
        })
      }
      const entry = ledger.get(input.idempotencyKey)
      if (entry === undefined) {
        return outboundWriteReceiptLookupResultSchema.parse({
          status: 'not-found',
          provider: 'external-adapter',
          idempotencyKey: input.idempotencyKey,
        })
      }
      if (entry.state === 'pending') {
        return outboundWriteReceiptLookupResultSchema.parse({
          status: 'pending',
          provider: 'external-adapter',
          idempotencyKey: input.idempotencyKey,
          reason: '医院计费系统仍在对账处理中',
          reconciliationState: 'reconciliation-frozen',
        })
      }
      return outboundWriteReceiptLookupResultSchema.parse({
        status: 'found',
        provider: 'external-adapter',
        idempotencyKey: input.idempotencyKey,
        submitStatus: entry.state,
        ...(entry.externalReceiptId === undefined ? {} : { externalReceiptId: entry.externalReceiptId }),
        recordedAt: entry.recordedAt,
        ...(entry.rejectionCode === undefined ? {} : { rejectionCode: entry.rejectionCode }),
        ...(entry.reason === undefined ? {} : { reason: entry.reason }),
        reconciliationState: 'reconciled',
      })
    },
  }
}

// ── 2. external-clinical-write reference adapter ─────────────────────────────

export interface ReferenceExternalClinicalWriteAdapter extends ExternalClinicalWritePort {
  readonly faults: ProgrammableFaultController
  setCapabilities(next: Partial<Omit<ExternalClinicalWriteCapabilities, 'provider'>>): void
  setExpectedVersionForPatient(patientId: string, version: number): void
  programRejection(idempotencyKey: string, rejection: {
    readonly rejectionCode: string
    readonly reason: string
    readonly retryable?: boolean | undefined
  }): void
  settlePendingReceipt(
    idempotencyKey: string,
    outcome: {
      readonly submitStatus: 'submitted' | 'rejected'
      readonly externalReceiptId?: string | undefined
      readonly rejectionCode?: string | undefined
      readonly reason?: string | undefined
    },
  ): void
  /**
   * Advances (or tests duplicate/regressed) post-submission downstream status
   * (`accepted` / `returned` / `cancelled` / `completed`) using monotonic
   * `stateSequence` semantics. Emits a corresponding status-stream envelope for
   * `pollStatusUpdates()` when `supportsStatusPush` is enabled.
   */
  transitionDownstreamStatus(
    idempotencyKey: string,
    nextState: ExternalClinicalWriteDownstreamState,
    options?: { readonly occurredAt?: string | undefined; readonly messageId?: string | undefined },
  ): {
    readonly envelope: ExternalClinicalWriteStatusEnvelope
    readonly applied: 'advance' | 'duplicate' | 'regressed'
  }
  /**
   * Convenience test-double helper simulating "submitted, then returned with
   * reason" (e.g. hospital pharmacist rejects a prescription or executing
   * department refuses a diagnostic request after submission).
   */
  returnSubmission(
    idempotencyKey: string,
    input: {
      readonly returnReason: string
      readonly returnedBy: string
      readonly returnedByKind?: 'role' | 'system' | undefined
      readonly returnedAt?: string | undefined
      readonly stateSequence?: number | undefined
    },
  ): {
    readonly envelope: ExternalClinicalWriteStatusEnvelope
    readonly applied: 'advance' | 'duplicate' | 'regressed'
  }
  emitStatusHeartbeat(occurredAt?: string): ExternalClinicalWriteStatusEnvelope
  setHeartbeatInterrupted(interrupted: boolean): void
}

export interface CreateReferenceExternalClinicalWriteAdapterOptions {
  readonly sourceSystem?: string | undefined
  readonly supportedWriteKinds?: readonly ExternalClinicalWriteKind[] | undefined
  readonly supportsExpectedVersion?: boolean | undefined
  readonly supportsRevision?: boolean | undefined
  readonly supportsReceiptLookup?: boolean | undefined
  readonly supportsStatusPush?: boolean | undefined
  readonly heartbeatIntervalMs?: number | undefined
  readonly maxBatchSize?: number | undefined
  readonly now?: (() => Date) | undefined
}

interface StoredClinicalWriteEntry {
  readonly payloadHash: string
  readonly state: 'submitted' | 'rejected' | 'pending'
  readonly externalReceiptId?: string | undefined
  readonly rejectionCode?: string | undefined
  readonly reason?: string | undefined
  readonly recordedAt: string
  readonly changesetId: string
  readonly writeKind: ExternalClinicalWriteKind
  readonly patientId: string
  readonly downstreamStatus?: ExternalClinicalWriteDownstreamState | undefined
  readonly versionAdvanced?: boolean | undefined
}

export function createReferenceExternalClinicalWriteAdapter(
  options: CreateReferenceExternalClinicalWriteAdapterOptions = {},
): ReferenceExternalClinicalWriteAdapter {
  const defaultSourceSystem = options.sourceSystem ?? 'reference-hospital-clinical-write'
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 30_000
  const now = options.now ?? (() => new Date())
  const faults = new ProgrammableFaultController()
  let capabilities: ExternalClinicalWriteCapabilities = externalClinicalWriteCapabilitiesSchema.parse({
    provider: 'external-adapter',
    supportedWriteKinds: [
      ...(options.supportedWriteKinds ?? [
        'medication-order-draft',
        'diagnostic-request-draft',
        'clinical-note-draft',
        'diagnosis-draft',
        'document-archive',
      ]),
    ],
    supportsExpectedVersion: options.supportsExpectedVersion ?? true,
    supportsRevision: options.supportsRevision ?? true,
    supportsReceiptLookup: options.supportsReceiptLookup ?? true,
    supportsStatusPush: options.supportsStatusPush ?? true,
    maxBatchSize: options.maxBatchSize ?? 20,
    readOnly: (options.supportedWriteKinds?.length ?? 5) === 0,
  })
  const patientVersions = new Map<string, number>()
  const ledger = new Map<string, StoredClinicalWriteEntry>()
  const statusStream: ExternalClinicalWriteStatusEnvelope[] = []
  const programmedRejections = new Map<string, {
    readonly rejectionCode: string
    readonly reason: string
    readonly retryable: boolean
  }>()
  let seq = 0
  let streamSeq = 0
  let heartbeatInterrupted = false

  const recordStatusEnvelope = (
    idempotencyKey: string,
    entry: StoredClinicalWriteEntry,
    downstreamStatus: ExternalClinicalWriteDownstreamState,
    emitOptions?: { readonly occurredAt?: string | undefined; readonly messageId?: string | undefined },
  ): ExternalClinicalWriteStatusEnvelope => {
    streamSeq += 1
    const occurredAt = emitOptions?.occurredAt ?? downstreamStatus.updatedAt
    const envelope: ExternalClinicalWriteStatusEnvelope = {
      portKey: 'external-clinical-write',
      sourceSystem: defaultSourceSystem,
      messageId:
        emitOptions?.messageId
        ?? `ext-write-status:${entry.externalReceiptId ?? idempotencyKey}:seq-${downstreamStatus.stateSequence}:s${streamSeq}`,
      streamSequence: streamSeq,
      cursorToken: `seq:${streamSeq}`,
      occurredAt,
      eventKind: 'status',
      entityId: idempotencyKey,
      stateSequence: downstreamStatus.stateSequence,
      payload: {
        sourceSystem: defaultSourceSystem,
        idempotencyKey,
        externalReceiptId: entry.externalReceiptId ?? `ext-write-${idempotencyKey}`,
        changesetId: entry.changesetId,
        writeKind: entry.writeKind,
        patientId: entry.patientId,
        downstreamStatus,
      },
    }
    statusStream.push(envelope)
    return envelope
  }

  const transitionDownstreamStatus: ReferenceExternalClinicalWriteAdapter['transitionDownstreamStatus'] = (
    idempotencyKey,
    rawNextState,
    emitOptions,
  ) => {
    const existing = ledger.get(idempotencyKey)
    if (existing === undefined || existing.state !== 'submitted') {
      throw new Error(`No submitted external clinical write entry found for idempotencyKey "${idempotencyKey}"`)
    }
    const nextState = externalClinicalWriteDownstreamStateSchema.parse(rawNextState)
    const comparison = compareMonotonicStateSequence(
      existing.downstreamStatus?.stateSequence ?? null,
      nextState.stateSequence,
    )
    const envelope = recordStatusEnvelope(idempotencyKey, existing, nextState, emitOptions)
    if (comparison === 'advance') {
      ledger.set(idempotencyKey, {
        ...existing,
        downstreamStatus: nextState,
      })
    }
    return { envelope, applied: comparison }
  }

  return {
    portKey: 'external-clinical-write',
    provider: 'external-adapter',
    faults,
    setCapabilities(next): void {
      const supportedWriteKinds = next.supportedWriteKinds ?? capabilities.supportedWriteKinds
      capabilities = externalClinicalWriteCapabilitiesSchema.parse({
        ...capabilities,
        ...next,
        provider: 'external-adapter',
        supportedWriteKinds: [...supportedWriteKinds],
        readOnly: next.readOnly ?? supportedWriteKinds.length === 0,
      })
    },
    setExpectedVersionForPatient(patientId: string, version: number): void {
      patientVersions.set(patientId, version)
    },
    programRejection(idempotencyKey, rejection): void {
      programmedRejections.set(idempotencyKey, {
        rejectionCode: rejection.rejectionCode,
        reason: rejection.reason,
        retryable: rejection.retryable ?? false,
      })
    },
    settlePendingReceipt(idempotencyKey, outcome): void {
      const existing = ledger.get(idempotencyKey)
      if (existing === undefined) {
        throw new Error(`No external clinical write entry found for idempotencyKey "${idempotencyKey}"`)
      }
      const recordedAt = now().toISOString()
      const externalReceiptId = outcome.externalReceiptId ?? existing.externalReceiptId ?? `ext-write-settled-${++seq}`
      const initialDownstreamStatus: ExternalClinicalWriteDownstreamState | undefined =
        outcome.submitStatus === 'submitted'
          ? {
              status: 'accepted',
              stateSequence: 1,
              updatedAt: recordedAt,
            }
          : undefined
      const shouldAdvanceVersion =
        outcome.submitStatus === 'submitted'
        && existing.state !== 'submitted'
        && existing.versionAdvanced !== true
      const trackedVersion = patientVersions.get(existing.patientId)
      if (shouldAdvanceVersion && trackedVersion !== undefined) {
        patientVersions.set(existing.patientId, trackedVersion + 1)
      }
      const updated: StoredClinicalWriteEntry = {
        ...existing,
        state: outcome.submitStatus,
        ...(outcome.submitStatus === 'submitted' ? { externalReceiptId } : {}),
        ...(outcome.rejectionCode === undefined ? {} : { rejectionCode: outcome.rejectionCode }),
        ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
        recordedAt,
        ...(initialDownstreamStatus === undefined ? {} : { downstreamStatus: initialDownstreamStatus }),
        ...(shouldAdvanceVersion || existing.versionAdvanced === true ? { versionAdvanced: true } : {}),
      }
      ledger.set(idempotencyKey, updated)
      if (initialDownstreamStatus !== undefined) {
        recordStatusEnvelope(idempotencyKey, updated, initialDownstreamStatus)
      }
    },
    transitionDownstreamStatus,
    returnSubmission(idempotencyKey, input) {
      const existing = ledger.get(idempotencyKey)
      if (existing === undefined || existing.state !== 'submitted') {
        throw new Error(`No submitted external clinical write entry found for idempotencyKey "${idempotencyKey}"`)
      }
      const returnedAt = input.returnedAt ?? now().toISOString()
      const nextSequence = input.stateSequence ?? ((existing.downstreamStatus?.stateSequence ?? 0) + 1)
      return transitionDownstreamStatus(idempotencyKey, {
        status: 'returned',
        stateSequence: nextSequence,
        updatedAt: returnedAt,
        returnReason: input.returnReason,
        returnedBy: input.returnedBy,
        ...(input.returnedByKind === undefined ? {} : { returnedByKind: input.returnedByKind }),
        returnedAt,
      })
    },
    emitStatusHeartbeat(occurredAt?: string): ExternalClinicalWriteStatusEnvelope {
      streamSeq += 1
      const ts = occurredAt ?? now().toISOString()
      const envelope: ExternalClinicalWriteStatusEnvelope = {
        portKey: 'external-clinical-write',
        sourceSystem: defaultSourceSystem,
        messageId: `ext-write-hb:${streamSeq}`,
        streamSequence: streamSeq,
        cursorToken: `seq:${streamSeq}`,
        occurredAt: ts,
        eventKind: 'heartbeat',
        heartbeatIntervalMs,
      }
      if (!heartbeatInterrupted) {
        statusStream.push(envelope)
      }
      return envelope
    },
    setHeartbeatInterrupted(interrupted: boolean): void {
      heartbeatInterrupted = interrupted
    },
    async getCapabilities(): Promise<ExternalClinicalWriteCapabilities> {
      return externalClinicalWriteCapabilitiesSchema.parse(capabilities)
    },
    async submitCommand(
      rawInput: ExternalClinicalWriteSubmitInput,
    ): Promise<OutboundWriteSubmitResult> {
      const input = externalClinicalWriteSubmitInputSchema.parse(rawInput)
      if (capabilities.readOnly || !capabilities.supportedWriteKinds.includes(input.writeKind)) {
        return outboundWriteSubmitResultSchema.parse({
          status: 'unsupported',
          provider: 'external-adapter',
          idempotencyKey: input.idempotencyKey,
          reason: `对端医院接口不支持临床写入类型 "${input.writeKind}"`,
          reconciliationState: 'none',
        })
      }

      if (input.replacesExternalId !== undefined && !capabilities.supportsRevision) {
        return outboundWriteSubmitResultSchema.parse({
          status: 'unsupported',
          provider: 'external-adapter',
          idempotencyKey: input.idempotencyKey,
          reason: '对端医院接口不支持回写修订（supportsRevision=false）',
          reconciliationState: 'none',
        })
      }

      const payloadHash = canonicalJsonHash({
        changesetId: input.changesetId,
        stepIndex: input.stepIndex,
        writeKind: input.writeKind,
        patientId: input.patientId,
        encounterId: input.encounterId ?? null,
        expectedVersion: input.expectedVersion ?? null,
        replacesExternalId: input.replacesExternalId ?? null,
        approvedByActorId: input.approvedByActorId,
        payload: input.payload,
      })

      const existing = ledger.get(input.idempotencyKey)
      if (existing !== undefined) {
        if (existing.payloadHash !== payloadHash) {
          return outboundWriteSubmitResultSchema.parse({
            status: 'rejected',
            provider: 'external-adapter',
            idempotencyKey: input.idempotencyKey,
            rejectionCode: 'IDEMPOTENCY_KEY_CONFLICT',
            reason: '同一确定性幂等键对应不同临床指令载荷，拒绝覆盖重发',
            retryable: false,
            reconciliationState: 'none',
          })
        }
        if (existing.state === 'submitted' && existing.externalReceiptId !== undefined) {
          return outboundWriteSubmitResultSchema.parse({
            status: 'submitted',
            provider: 'external-adapter',
            idempotencyKey: input.idempotencyKey,
            externalReceiptId: existing.externalReceiptId,
            acceptedAt: existing.recordedAt,
            externalStatus: 'accepted-draft',
            reconciliationState: 'none',
            replayed: true,
          })
        }
        if (existing.state === 'pending') {
          return outboundWriteSubmitResultSchema.parse({
            status: 'unknown',
            provider: 'external-adapter',
            idempotencyKey: input.idempotencyKey,
            errorCode: 'ambiguous-response',
            reason: '临床写入指令处于对账冻结态，请按原幂等键查询回执',
            reconciliationState: 'reconciliation-frozen',
            mustLookupByOriginalKey: true,
          })
        }
        if (existing.state === 'rejected') {
          return outboundWriteSubmitResultSchema.parse({
            status: 'rejected',
            provider: 'external-adapter',
            idempotencyKey: input.idempotencyKey,
            rejectionCode: existing.rejectionCode ?? 'REJECTED',
            reason: existing.reason ?? '临床写入指令已被对端拒绝',
            retryable: false,
            reconciliationState: 'none',
          })
        }
      }

      const currentVersion = patientVersions.get(input.patientId)
      if (
        capabilities.supportsExpectedVersion
        && currentVersion !== undefined
        && input.expectedVersion !== undefined
        && input.expectedVersion !== currentVersion
      ) {
        return outboundWriteSubmitResultSchema.parse({
          status: 'rejected',
          provider: 'external-adapter',
          idempotencyKey: input.idempotencyKey,
          rejectionCode: 'EXPECTED_VERSION_MISMATCH',
          reason: `目标上下文版本冲突（期望 ${input.expectedVersion}，当前 ${currentVersion}）`,
          retryable: false,
          reconciliationState: 'none',
        })
      }

      const fault = faults.consumeFault('submitCommand')
      if (fault !== undefined) {
        const recordedAt = now().toISOString()
        if (fault.kind === 'ambiguous-write-committed') {
          seq += 1
          const externalReceiptId = `ext-write-${seq}`
          const initialDownstreamStatus: ExternalClinicalWriteDownstreamState = {
            status: 'accepted',
            stateSequence: 1,
            updatedAt: recordedAt,
          }
          const entry: StoredClinicalWriteEntry = {
            payloadHash,
            state: 'submitted',
            externalReceiptId,
            recordedAt,
            changesetId: input.changesetId,
            writeKind: input.writeKind,
            patientId: input.patientId,
            downstreamStatus: initialDownstreamStatus,
            versionAdvanced: true,
          }
          ledger.set(input.idempotencyKey, entry)
          recordStatusEnvelope(input.idempotencyKey, entry, initialDownstreamStatus)
          if (currentVersion !== undefined) {
            patientVersions.set(input.patientId, currentVersion + 1)
          }
          return outboundWriteSubmitResultSchema.parse({
            status: 'unknown',
            provider: 'external-adapter',
            idempotencyKey: input.idempotencyKey,
            errorCode: 'timeout',
            reason: fault.reason ?? '临床写入提交超时，远端可能已落盘，进入对账冻结（严禁换键重发）',
            reconciliationState: 'reconciliation-frozen',
            mustLookupByOriginalKey: true,
          })
        }
        if (fault.kind === 'ambiguous-write-pending') {
          ledger.set(input.idempotencyKey, {
            payloadHash,
            state: 'pending',
            recordedAt,
            changesetId: input.changesetId,
            writeKind: input.writeKind,
            patientId: input.patientId,
          })
          return outboundWriteSubmitResultSchema.parse({
            status: 'unknown',
            provider: 'external-adapter',
            idempotencyKey: input.idempotencyKey,
            errorCode: 'ambiguous-response',
            reason: fault.reason ?? '临床写入对端处理中，进入对账冻结',
            reconciliationState: 'reconciliation-frozen',
            mustLookupByOriginalKey: true,
          })
        }
        return outboundWriteSubmitResultSchema.parse({
          status: 'unknown',
          provider: 'external-adapter',
          idempotencyKey: input.idempotencyKey,
          errorCode: fault.kind === 'timeout' ? 'timeout' : 'upstream-unavailable',
          reason: fault.reason ?? '临床写入对端超时或不可用，进入对账冻结',
          reconciliationState: 'reconciliation-frozen',
          mustLookupByOriginalKey: true,
        })
      }

      const programmedReject = programmedRejections.get(input.idempotencyKey)
      if (programmedReject !== undefined) {
        ledger.set(input.idempotencyKey, {
          payloadHash,
          state: 'rejected',
          rejectionCode: programmedReject.rejectionCode,
          reason: programmedReject.reason,
          recordedAt: now().toISOString(),
          changesetId: input.changesetId,
          writeKind: input.writeKind,
          patientId: input.patientId,
        })
        return outboundWriteSubmitResultSchema.parse({
          status: 'rejected',
          provider: 'external-adapter',
          idempotencyKey: input.idempotencyKey,
          rejectionCode: programmedReject.rejectionCode,
          reason: programmedReject.reason,
          retryable: programmedReject.retryable,
          reconciliationState: 'none',
        })
      }

      seq += 1
      const recordedAt = now().toISOString()
      const externalReceiptId = `ext-write-${seq}`
      const initialDownstreamStatus: ExternalClinicalWriteDownstreamState = {
        status: 'accepted',
        stateSequence: 1,
        updatedAt: recordedAt,
      }
      const entry: StoredClinicalWriteEntry = {
        payloadHash,
        state: 'submitted',
        externalReceiptId,
        recordedAt,
        changesetId: input.changesetId,
        writeKind: input.writeKind,
        patientId: input.patientId,
        downstreamStatus: initialDownstreamStatus,
        versionAdvanced: true,
      }
      ledger.set(input.idempotencyKey, entry)
      recordStatusEnvelope(input.idempotencyKey, entry, initialDownstreamStatus)
      if (currentVersion !== undefined) {
        patientVersions.set(input.patientId, currentVersion + 1)
      }

      return outboundWriteSubmitResultSchema.parse({
        status: 'submitted',
        provider: 'external-adapter',
        idempotencyKey: input.idempotencyKey,
        externalReceiptId,
        acceptedAt: recordedAt,
        externalStatus: 'accepted-draft',
        reconciliationState: 'none',
      })
    },
    async lookupReceipt(
      rawInput: OutboundWriteReceiptLookupInput,
    ): Promise<OutboundWriteReceiptLookupResult> {
      const input = outboundWriteReceiptLookupInputSchema.parse(rawInput)
      const fault = faults.consumeFault('lookupReceipt')
      if (fault !== undefined) {
        const mapped = faultToSyncQueryUnknown(fault)
        return outboundWriteReceiptLookupResultSchema.parse({
          status: 'unknown',
          provider: 'external-adapter',
          idempotencyKey: input.idempotencyKey,
          errorCode: mapped.errorCode,
          reason: mapped.reason,
          retryable: mapped.retryable,
        })
      }
      if (!capabilities.supportsReceiptLookup) {
        return outboundWriteReceiptLookupResultSchema.parse({
          status: 'unknown',
          provider: 'external-adapter',
          idempotencyKey: input.idempotencyKey,
          errorCode: 'upstream-unavailable',
          reason: '对端接口未声明支持按原幂等键查回执',
          retryable: false,
        })
      }
      const entry = ledger.get(input.idempotencyKey)
      if (entry === undefined) {
        return outboundWriteReceiptLookupResultSchema.parse({
          status: 'not-found',
          provider: 'external-adapter',
          idempotencyKey: input.idempotencyKey,
        })
      }
      if (entry.state === 'pending') {
        return outboundWriteReceiptLookupResultSchema.parse({
          status: 'pending',
          provider: 'external-adapter',
          idempotencyKey: input.idempotencyKey,
          reason: '对端临床写入指令仍在处理中',
          reconciliationState: 'reconciliation-frozen',
        })
      }
      return outboundWriteReceiptLookupResultSchema.parse({
        status: 'found',
        provider: 'external-adapter',
        idempotencyKey: input.idempotencyKey,
        submitStatus: entry.state,
        ...(entry.externalReceiptId === undefined ? {} : { externalReceiptId: entry.externalReceiptId }),
        recordedAt: entry.recordedAt,
        ...(entry.rejectionCode === undefined ? {} : { rejectionCode: entry.rejectionCode }),
        ...(entry.reason === undefined ? {} : { reason: entry.reason }),
        reconciliationState: 'reconciled',
        ...(entry.downstreamStatus === undefined ? {} : { downstreamStatus: entry.downstreamStatus }),
      })
    },
    async handshake(
      rawInput: InboundStatusHandshakeInput,
    ): Promise<InboundStatusHandshakeResult> {
      const input = inboundStatusHandshakeInputSchema.parse(rawInput)
      const fault = faults.consumeFault('handshake')
      if (fault !== undefined) {
        return inboundStatusHandshakeResultSchema.parse(faultToSyncQueryUnknown(fault))
      }
      if (!capabilities.supportsStatusPush) {
        return inboundStatusHandshakeResultSchema.parse({
          status: 'unconnected',
          provider: 'unconnected',
          reason: '对端临床写入接口未声明支持状态流推送（supportsStatusPush=false）',
        })
      }
      return inboundStatusHandshakeResultSchema.parse({
        status: 'ready',
        provider: 'external-adapter',
        sourceSystem: input.sourceSystem,
        subscriptionStatus: heartbeatInterrupted ? 'suspended' : 'active',
        heartbeatIntervalMs,
        supportsFetchById: false,
        supportsSequenceBackfill: true,
        ...(streamSeq > 0 ? { latestSequence: streamSeq } : {}),
        ...(input.cursorToken === undefined ? {} : { cursorToken: input.cursorToken }),
        handshookAt: now().toISOString(),
      })
    },
    async pollStatusUpdates(
      rawInput: InboundFeedPullInput,
    ): Promise<ExternalClinicalWriteStatusPollResult> {
      const input = inboundFeedPullInputSchema.parse(rawInput)
      const fault = faults.consumeFault('pollStatusUpdates')
      if (fault !== undefined) {
        return externalClinicalWriteStatusPollResultSchema.parse(faultToSyncQueryUnknown(fault))
      }
      if (!capabilities.supportsStatusPush) {
        return externalClinicalWriteStatusPollResultSchema.parse({
          status: 'unconnected',
          provider: 'unconnected',
          reason: '对端临床写入接口未声明支持状态流推送（supportsStatusPush=false）',
        })
      }
      const effectiveAfterSequence = resolveInboundFeedAfterSequence(input)
      const filtered = statusStream.filter((env) => {
        if (env.sourceSystem !== input.sourceSystem) return false
        if (heartbeatInterrupted && env.eventKind === 'heartbeat') return false
        if (effectiveAfterSequence !== undefined && env.streamSequence <= effectiveAfterSequence) return false
        if (input.fromSequence !== undefined && env.streamSequence < input.fromSequence) return false
        if (input.toSequence !== undefined && env.streamSequence > input.toSequence) return false
        return true
      })
      const limit = input.limit ?? 100
      const page = filtered.slice(0, limit)
      const last = page[page.length - 1]
      return externalClinicalWriteStatusPollResultSchema.parse({
        status: 'ready',
        provider: 'external-adapter',
        sourceSystem: input.sourceSystem,
        events: page,
        ...(last === undefined ? {} : { nextCursorToken: `seq:${last.streamSequence}` }),
        ...(streamSeq > 0 ? { latestSequence: streamSeq } : {}),
        hasMore: filtered.length > page.length,
      })
    },
  }
}
