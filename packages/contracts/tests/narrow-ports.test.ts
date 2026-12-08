import { describe, expect, it } from 'vitest'
import {
  CAPABILITY_PORT_KEYS,
  INBOUND_DATA_FEED_PORT_KEYS,
  INBOUND_PIPELINE_PORT_KEYS,
  NARROW_PORT_CATALOG,
  NARROW_PORT_RELIABILITY_CATEGORIES,
  buildDeterministicIdempotencyKey,
  chargeCaptureSubmitInputSchema,
  compareMonotonicStateSequence,
  computeStatusStreamSyncStatus,
  criticalAlertStatusEnvelopeSchema,
  detectInboundSequenceGap,
  diagnosticReportFeedEnvelopeSchema,
  externalClinicalWriteCapabilitiesSchema,
  externalClinicalWriteDownstreamStateSchema,
  externalClinicalWriteStatusEnvelopeSchema,
  externalClinicalWriteSubmitInputSchema,
  externalEvidenceQueryInputSchema,
  externalEvidenceQueryResultSchema,
  inboundCallbackSignatureInputSchema,
  inboundCallbackVerificationResultSchema,
  inboundFeedPullInputSchema,
  inboundStatusHandshakeInputSchema,
  inboundStatusHandshakeResultSchema,
  isInboundHeartbeatTimedOut,
  medicationListQueryResultSchema,
  narrowPortDescriptorSchema,
  outboundNotificationDispatchResultSchema,
  outboundWriteReceiptLookupResultSchema,
  outboundWriteSubmitResultSchema,
  patientChannelInboundCallbackPayloadSchema,
  patientEncounterFeedEnvelopeSchema,
  paymentGatePolicyQueryResultSchema,
  serviceRequestFeedEnvelopeSchema,
  staffIdentityQueryInputSchema,
  staffIdentityQueryResultSchema,
  staffIdentityRecordSchema,
} from '../src/narrow-ports.ts'

describe('narrow-ports shared reliability contracts', () => {
  it('aligns NARROW_PORT_CATALOG 1:1 with CAPABILITY_PORT_KEYS across all 5 reliability categories', () => {
    const keys = Object.keys(NARROW_PORT_CATALOG)
    expect(keys).toEqual([...CAPABILITY_PORT_KEYS])
    expect(keys).toHaveLength(11)

    const coveredCategories = new Set<string>()
    for (const portKey of CAPABILITY_PORT_KEYS) {
      const parsed = narrowPortDescriptorSchema.parse(NARROW_PORT_CATALOG[portKey])
      expect(parsed.portKey).toBe(portKey)
      coveredCategories.add(parsed.reliabilityCategory)
    }

    expect([...coveredCategories].toSorted()).toEqual([...NARROW_PORT_RELIABILITY_CATEGORIES].toSorted())
    expect(INBOUND_DATA_FEED_PORT_KEYS).toEqual([
      'patient-encounter-feed',
      'service-request-feed',
      'diagnostic-report-feed',
    ])
    expect(INBOUND_PIPELINE_PORT_KEYS).toEqual([
      'patient-encounter-feed',
      'service-request-feed',
      'diagnostic-report-feed',
      'critical-alert-status',
      'external-clinical-write',
      'patient-channel',
    ])
  })

  it('validates synchronous query 3-state schemas for staff-identity, medication-list, payment-gate-policy, and external-evidence-source', () => {
    expect(staffIdentityQueryInputSchema.safeParse({
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
    }).success).toBe(false)

    expect(staffIdentityQueryInputSchema.parse({
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      externalStaffId: 'DOC-1001',
      timeoutMs: 3_000,
    }).externalStaffId).toBe('DOC-1001')

    expect(staffIdentityQueryResultSchema.parse({
      status: 'unconnected',
      provider: 'unconnected',
      reason: '未接入医院人员目录',
    }).status).toBe('unconnected')

    const medReady = medicationListQueryResultSchema.parse({
      status: 'ready',
      provider: 'external-adapter',
      retrievedAt: '2026-12-08T10:00:00+08:00',
      data: {
        patientId: 'patient-1',
        medications: [
          {
            medicationOrderId: 'ord-1',
            sourceSystem: 'his-rx',
            sourceOrigin: 'external-his',
            medicationCode: 'ASP-100',
            medicationDisplay: '阿司匹林肠溶片 100mg',
            status: 'active',
          },
        ],
        snapshotHash: 'a'.repeat(64),
        authoritativeAsOf: '2026-12-08T10:00:00+08:00',
      },
    })
    expect(medReady.status).toBe('ready')

    const medUnknown = medicationListQueryResultSchema.parse({
      status: 'unknown',
      provider: 'external-adapter',
      reason: '药房接口超时',
      errorCode: 'timeout',
      retryable: true,
    })
    expect(medUnknown.status).toBe('unknown')

    const gateExternal = paymentGatePolicyQueryResultSchema.parse({
      status: 'ready',
      provider: 'internal',
      data: {
        policy: 'external',
        gateDecision: 'pass',
        paymentStatus: 'not-applicable',
        requiresLocalPayment: false,
        reasonZh: '由医院外部收费系统把关',
      },
    })
    expect(gateExternal.status).toBe('ready')

    const evidenceUnconnected = externalEvidenceQueryResultSchema.parse({
      status: 'unconnected',
      provider: 'unconnected',
      reason: '未接入院外档案',
    })
    expect(evidenceUnconnected.status).toBe('unconnected')

    // staffIdentityRecordSchema supports optional email
    expect(staffIdentityRecordSchema.parse({
      actorId: 'actor-1',
      practitionerId: 'prac-1',
      displayName: '林主任',
      active: true,
      email: 'lin@hospital.local',
      roles: [],
    }).email).toBe('lin@hospital.local')
    expect(staffIdentityRecordSchema.safeParse({
      actorId: 'actor-1',
      practitionerId: 'prac-1',
      displayName: '林主任',
      active: true,
      email: '   ',
      roles: [],
    }).success).toBe(false)

    // externalEvidenceQueryInputSchema strict validation
    const validEvidenceInput = externalEvidenceQueryInputSchema.parse({
      context: { workspaceId: 'ws-1', epoch: 'epoch-1' },
      subject: {
        kind: 'outpatient',
        id: 'case-1',
        patientId: 'patient-1',
        sourceCaseId: 'src-1',
      },
      asOf: '2026-12-08T10:00:00+08:00',
      scope: 'all',
      timeoutMs: 3_000,
    })
    expect(validEvidenceInput.subject.kind).toBe('outpatient')
    expect(externalEvidenceQueryInputSchema.parse({
      context: { workspaceId: 'ws-1', epoch: 'epoch-1' },
      subject: { kind: 'inpatient', id: 'adm-1', patientId: 'patient-1' },
      asOf: '2026-12-08',
    }).asOf).toBe('2026-12-08')
    expect(externalEvidenceQueryInputSchema.safeParse({
      context: { workspaceId: '   ', epoch: 'epoch-1' },
      subject: { kind: 'outpatient', id: 'case-1', patientId: 'patient-1' },
    }).success).toBe(false)
    expect(externalEvidenceQueryInputSchema.safeParse({
      context: { workspaceId: 'ws-1', epoch: 'epoch-1', extra: 'nope' },
      subject: { kind: 'outpatient', id: 'case-1', patientId: 'patient-1' },
    }).success).toBe(false)
    expect(externalEvidenceQueryInputSchema.safeParse({
      context: { workspaceId: 'ws-1', epoch: 'epoch-1' },
      subject: { kind: 'emergency', id: 'case-1', patientId: 'patient-1' },
    }).success).toBe(false)
    expect(externalEvidenceQueryInputSchema.safeParse({
      context: { workspaceId: 'ws-1', epoch: 'epoch-1' },
      subject: { kind: 'outpatient', id: 'case-1', patientId: 'patient-1' },
      asOf: 'not-a-timestamp',
    }).success).toBe(false)
    expect(externalEvidenceQueryInputSchema.safeParse({
      context: { workspaceId: 'ws-1', epoch: 'epoch-1' },
      subject: { kind: 'outpatient', id: 'case-1', patientId: 'patient-1' },
      timeoutMs: 0,
    }).success).toBe(false)

    // inboundStatusHandshake schemas aligned for critical-alert-status & external-clinical-write
    expect(inboundStatusHandshakeInputSchema.parse({
      sourceSystem: 'hospital-his',
      cursorToken: 'seq:10',
    }).sourceSystem).toBe('hospital-his')
    expect(inboundStatusHandshakeResultSchema.parse({
      status: 'unconnected',
      provider: 'unconnected',
      reason: '未接入',
    }).status).toBe('unconnected')
  })

  it('validates inbound data feed envelopes, revision semantics, sequence gap detection, and heartbeat timeout', () => {
    expect(inboundFeedPullInputSchema.safeParse({
      sourceSystem: 'lis-main',
      fromSequence: 10,
      toSequence: 5,
    }).success).toBe(false)

    const reportRev = diagnosticReportFeedEnvelopeSchema.parse({
      portKey: 'diagnostic-report-feed',
      sourceSystem: 'lis-main',
      messageId: 'msg-102',
      sequence: 42,
      occurredAt: '2026-12-08T10:05:00+08:00',
      eventKind: 'event',
      revision: {
        action: 'correct',
        sourceRevision: 'rev-2',
        supersedesSourceRevision: 'rev-1',
        sourceIssuedAt: '2026-12-08T10:04:00+08:00',
        postFinalRevision: true,
        contentSha256: 'b'.repeat(64),
      },
      payload: {
        sourceSystem: 'lis-main',
        fillerReportNo: 'LIS-2026-0001',
        externalPatientId: 'EXT-P1',
        category: 'laboratory',
        reportStatus: 'corrected',
        sourceRevision: 'rev-2',
        supersedesSourceRevision: 'rev-1',
        observations: [
          {
            code: 'LOINC-2160-0',
            display: '血清肌酐',
            valueQuantity: { value: 112, unit: 'umol/L' },
            status: 'corrected',
          },
        ],
      },
    })
    expect(reportRev.eventKind).toBe('event')

    const encounterMerge = patientEncounterFeedEnvelopeSchema.parse({
      portKey: 'patient-encounter-feed',
      sourceSystem: 'empi-his',
      messageId: 'msg-merge-1',
      sequence: 7,
      occurredAt: '2026-12-08T10:05:00+08:00',
      eventKind: 'event',
      revision: { action: 'update' },
      payload: {
        eventType: 'patient-merged',
        sourceSystem: 'empi-his',
        externalPatientId: 'PID-REAL-1',
        mergedFromExternalPatientId: 'PID-TEMP-9',
      },
    })
    expect(encounterMerge.eventKind).toBe('event')

    const serviceReqHeartbeat = serviceRequestFeedEnvelopeSchema.parse({
      portKey: 'service-request-feed',
      sourceSystem: 'his-orders',
      messageId: 'hb-9',
      sequence: 9,
      occurredAt: '2026-12-08T10:06:00+08:00',
      eventKind: 'heartbeat',
      heartbeatIntervalMs: 30_000,
    })
    expect(serviceReqHeartbeat.eventKind).toBe('heartbeat')

    expect(detectInboundSequenceGap(null, 1)).toEqual({ kind: 'contiguous' })
    expect(detectInboundSequenceGap(5, 6)).toEqual({ kind: 'contiguous' })
    expect(detectInboundSequenceGap(5, 5)).toEqual({ kind: 'duplicate-or-stale' })
    expect(detectInboundSequenceGap(5, 3)).toEqual({ kind: 'duplicate-or-stale' })
    expect(detectInboundSequenceGap(5, 9)).toEqual({
      kind: 'gap',
      gapFromSequence: 6,
      gapToSequence: 8,
    })

    expect(isInboundHeartbeatTimedOut({
      lastHeartbeatAt: '2026-12-08T10:00:00Z',
      now: '2026-12-08T10:00:45Z',
      heartbeatIntervalMs: 30_000,
    })).toBe(false)
    expect(isInboundHeartbeatTimedOut({
      lastHeartbeatAt: '2026-12-08T10:00:00Z',
      now: '2026-12-08T10:01:05Z',
      heartbeatIntervalMs: 30_000,
    })).toBe(true)
  })

  it('enforces monotonic inbound status-stream sequence and heartbeat interruption status', () => {
    const alertEnv = criticalAlertStatusEnvelopeSchema.parse({
      portKey: 'critical-alert-status',
      sourceSystem: 'lis-alert',
      messageId: 'alert-msg-1',
      streamSequence: 12,
      occurredAt: '2026-12-08T10:10:00+08:00',
      eventKind: 'status',
      entityId: 'ALERT-1',
      stateSequence: 2,
      payload: {
        sourceSystem: 'lis-alert',
        alertId: 'ALERT-1',
        patientId: 'patient-1',
        diagnosticReportId: 'report-1',
        diagnosticReportVersion: 1,
        state: 'acknowledged',
        stateSequence: 2,
        severity: 'critical',
        summaryZh: '血钾 6.8 mmol/L（已签收）',
        readOnly: true,
      },
    })
    expect(alertEnv.eventKind).toBe('status')

    expect(compareMonotonicStateSequence(null, 1)).toBe('advance')
    expect(compareMonotonicStateSequence(2, 3)).toBe('advance')
    expect(compareMonotonicStateSequence(2, 2)).toBe('duplicate')
    expect(compareMonotonicStateSequence(2, 1)).toBe('regressed')

    expect(computeStatusStreamSyncStatus({
      lastHeartbeatAt: '2026-12-08T10:00:00Z',
      now: '2026-12-08T10:00:20Z',
      heartbeatIntervalMs: 30_000,
    })).toBe('ok')
    expect(computeStatusStreamSyncStatus({
      lastHeartbeatAt: '2026-12-08T10:00:00Z',
      now: '2026-12-08T10:02:00Z',
      heartbeatIntervalMs: 30_000,
    })).toBe('interrupted')
  })

  it('validates outbound write four-state submit, reconciliation freeze, deterministic idempotency keys, and charge-capture reversal rule', () => {
    const key = buildDeterministicIdempotencyKey(['changeset', 'cs-100', 'step', '0'])
    expect(key).toBe('changeset:cs-100:step:0')

    expect(() => buildDeterministicIdempotencyKey(['changeset', '   '])).toThrow()

    expect(chargeCaptureSubmitInputSchema.safeParse({
      idempotencyKey: 'charge:enc-1:item-1:rev-2',
      workspaceId: 'ws-1',
      epoch: 'epoch-1',
      patientId: 'patient-1',
      encounterId: 'enc-1',
      action: 'credit-reversal',
      items: [
        {
          sourceItemId: 'item-1',
          itemCode: 'LAB-CBC',
          itemName: '血常规',
          quantity: 1,
          unitPriceFen: 2500,
          amountFen: -2500,
        },
      ],
      occurredAt: '2026-12-08T10:00:00+08:00',
    }).success).toBe(false)

    const capabilities = externalClinicalWriteCapabilitiesSchema.parse({
      provider: 'external-adapter',
      supportedWriteKinds: ['medication-order-draft', 'diagnostic-request-draft'],
      supportsExpectedVersion: true,
      supportsRevision: false,
      supportsReceiptLookup: true,
      maxBatchSize: 20,
      readOnly: false,
    })
    expect(capabilities.supportsReceiptLookup).toBe(true)

    const submitInput = externalClinicalWriteSubmitInputSchema.parse({
      idempotencyKey: key,
      changesetId: 'cs-100',
      stepIndex: 0,
      writeKind: 'medication-order-draft',
      patientId: 'patient-1',
      expectedVersion: 3,
      approvedByActorId: 'actor-doc-1',
      approvedAt: '2026-12-08T10:00:00+08:00',
      payload: { medicationCode: 'ASP-100' },
    })
    expect(submitInput.idempotencyKey).toBe(key)

    const unknownResult = outboundWriteSubmitResultSchema.parse({
      status: 'unknown',
      provider: 'external-adapter',
      idempotencyKey: key,
      errorCode: 'timeout',
      reason: 'HIS 写接口超时，结果不明，已冻结待查回执',
      reconciliationState: 'reconciliation-frozen',
      mustLookupByOriginalKey: true,
    })
    expect(unknownResult.reconciliationState).toBe('reconciliation-frozen')

    const foundReceipt = outboundWriteReceiptLookupResultSchema.parse({
      status: 'found',
      provider: 'external-adapter',
      idempotencyKey: key,
      submitStatus: 'submitted',
      externalReceiptId: 'HIS-ORD-9988',
      recordedAt: '2026-12-08T10:00:02+08:00',
      reconciliationState: 'reconciled',
      downstreamStatus: {
        status: 'returned',
        stateSequence: 2,
        updatedAt: '2026-12-08T10:03:00+08:00',
        returnReason: '华法林与阿司匹林联用需补充出血风险评估说明',
        returnedBy: 'hospital-pharmacist',
        returnedByKind: 'role',
        returnedAt: '2026-12-08T10:03:00+08:00',
      },
    })
    expect(foundReceipt.status).toBe('found')
    if (foundReceipt.status === 'found') {
      expect(foundReceipt.downstreamStatus?.status).toBe('returned')
    }

    // `returned` MUST include returnReason, returnedBy, and returnedAt
    expect(externalClinicalWriteDownstreamStateSchema.safeParse({
      status: 'returned',
      stateSequence: 2,
      updatedAt: '2026-12-08T10:03:00+08:00',
    }).success).toBe(false)

    for (const statusSample of [
      { status: 'accepted', stateSequence: 1, updatedAt: '2026-12-08T10:00:02+08:00' },
      { status: 'cancelled', stateSequence: 3, updatedAt: '2026-12-08T10:05:00+08:00', reason: '医生撤销' },
      { status: 'completed', stateSequence: 4, updatedAt: '2026-12-08T10:08:00+08:00' },
    ] as const) {
      expect(externalClinicalWriteDownstreamStateSchema.parse(statusSample).status).toBe(statusSample.status)
    }

    const pushEnvelope = externalClinicalWriteStatusEnvelopeSchema.parse({
      portKey: 'external-clinical-write',
      sourceSystem: 'hospital-his',
      messageId: 'write-status-msg-2',
      streamSequence: 2,
      occurredAt: '2026-12-08T10:03:00+08:00',
      eventKind: 'status',
      entityId: key,
      stateSequence: 2,
      payload: {
        sourceSystem: 'hospital-his',
        idempotencyKey: key,
        externalReceiptId: 'HIS-ORD-9988',
        downstreamStatus: {
          status: 'returned',
          stateSequence: 2,
          updatedAt: '2026-12-08T10:03:00+08:00',
          returnReason: '药师审方不通过：剂量超上限',
          returnedBy: 'hospital-pharmacist',
          returnedByKind: 'role',
          returnedAt: '2026-12-08T10:03:00+08:00',
        },
      },
    })
    expect(pushEnvelope.eventKind).toBe('status')
  })

  it('validates outbound notification dispatch and inbound callback signature verification contracts', () => {
    const dispatched = outboundNotificationDispatchResultSchema.parse({
      status: 'accepted',
      provider: 'external-adapter',
      notificationId: 'notif-1',
      idempotencyKey: 'outbox:evt-1',
      externalDeliveryId: 'wx-msg-101',
      acceptedAt: '2026-12-08T10:15:00+08:00',
      deliveryState: 'queued',
    })
    expect(dispatched.status).toBe('accepted')

    const sigInput = inboundCallbackSignatureInputSchema.parse({
      sourceSystem: 'wechat-hospital',
      rawBody: '{"callbackId":"cb-1"}',
      signatureHeader: 'sig-base64',
      timestampHeader: '2026-12-08T10:15:00Z',
      keyId: 'key-2026-q4',
      algorithm: 'ed25519',
    })
    expect(sigInput.algorithm).toBe('ed25519')

    const failedVerify = inboundCallbackVerificationResultSchema.parse({
      valid: false,
      provider: 'external-adapter',
      reasonCode: 'signature-invalid',
      reason: '回调签名不匹配',
    })
    expect(failedVerify.valid).toBe(false)

    const callbackPayload = patientChannelInboundCallbackPayloadSchema.parse({
      sourceSystem: 'wechat-hospital',
      callbackId: 'cb-1',
      clientSubmissionId: 'sub:patient-1:q-1',
      patientId: 'patient-1',
      channel: 'wechat-miniapp',
      callbackKind: 'questionnaire-submission',
      patientSupplied: true,
      sequence: 1,
      submittedAt: '2026-12-08T10:16:00+08:00',
      content: { systolicMmHg: 132 },
    })
    expect(callbackPayload.patientSupplied).toBe(true)
  })
})
